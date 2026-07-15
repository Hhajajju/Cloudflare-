/**
 * GRAM QUEST - SECURE ADSGRAM REWARD CLOUDFLARE WORKER
 * 
 * This Cloudflare Worker acts as a serverless backend for AdsGram callbacks.
 * It receives the callback from AdsGram, validates the Telegram User ID,
 * and securely updates Firestore using the official Google Firestore REST API
 * authenticated with Firebase Admin service account credentials.
 * 
 * Required Cloudflare Worker Secrets (configured in Settings -> Variables):
 * - FIREBASE_SERVICE_ACCOUNT: Full service account JSON credentials string (RECOMMENDED)
 *   OR individual variables:
 *   - FIREBASE_PROJECT_ID: Your Firebase Project ID
 *   - FIREBASE_CLIENT_EMAIL: Your Firebase service account client email
 *   - FIREBASE_PRIVATE_KEY: Your Firebase service account private key (with PEM header/footer)
 * 
 * Optional Cloudflare Worker Variables:
 * - FIREBASE_DATABASE_ID: Custom database ID (defaults to 'ai-studio-gramrewardminiap-562fcc1c-22e9-4cb0-a480-d844af74dc15')
 */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    
    // Handle standard AdsGram reward endpoint
    if (url.pathname === "/reward") {
      try {
        const userId = url.searchParams.get("userid");
        if (!userId) {
          return new Response("Missing userid", { status: 400 });
        }

        // Basic numeric validation for Telegram ID
        const isTelegramIdValid = /^\d+$/.test(userId);
        if (!isTelegramIdValid) {
          return new Response("Invalid userid format", { status: 400 });
        }

        // 1. Authenticate with Firebase Admin service account using Web Crypto
        let serviceAccount;
        try {
          if (env.FIREBASE_SERVICE_ACCOUNT) {
            serviceAccount = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
          } else {
            serviceAccount = {
              project_id: env.FIREBASE_PROJECT_ID,
              client_email: env.FIREBASE_CLIENT_EMAIL,
              private_key: env.FIREBASE_PRIVATE_KEY
            };
          }
        } catch (e) {
          console.error("[Worker] Failed to parse service account JSON:", e);
          return new Response("Internal Server Error: Failed to parse FIREBASE_SERVICE_ACCOUNT", { status: 500 });
        }

        if (!serviceAccount || !serviceAccount.project_id || !serviceAccount.client_email || !serviceAccount.private_key) {
          return new Response(
            "Worker configuration missing. Please set FIREBASE_SERVICE_ACCOUNT secret or individual FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY secrets.",
            { status: 500 }
          );
        }

        const projectId = serviceAccount.project_id;
        const databaseId = env.FIREBASE_DATABASE_ID || "ai-studio-gramrewardminiap-562fcc1c-22e9-4cb0-a480-d844af74dc15";

        console.log(`[Worker] Generating OAuth 2.0 Access Token for project ${projectId}, database ${databaseId}...`);
        const accessToken = await getGoogleAuthToken(serviceAccount);
        console.log("[Worker] OAuth token generated successfully.");

        // 2. Fetch User Profile from Firestore REST API
        const firestoreUserUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${userId}`;
        
        console.log(`[Worker] Fetching user profile for Telegram ID: ${userId}`);
        const userRes = await fetch(firestoreUserUrl, {
          headers: {
            "Authorization": `Bearer ${accessToken}`
          }
        });
        
        if (userRes.status === 404) {
          return new Response("User profile not found in database. Please register in the app first.", { status: 400 });
        }

        if (!userRes.ok) {
          const errMsg = await userRes.text();
          console.error(`[Worker] Failed to fetch user profile:`, errMsg);
          return new Response("Database lookup error", { status: 500 });
        }

        const userDoc = await userRes.json();
        const user = parseFirestoreDoc(userDoc);
        console.log(`[Worker] User profile found. Username: @${user.username || "unknown"}`);

        // 3. Perform Validation Checks (cooldown & daily limit)
        const lastClaimTimeStr = user.adsgramLastClaimTime;
        const todayStr = new Date().toDateString();
        let currentDailyCompleted = user.adsgramDailyCompletedCount || 0;
        if (lastClaimTimeStr && new Date(lastClaimTimeStr).toDateString() !== todayStr) {
          currentDailyCompleted = 0;
        }

        if (currentDailyCompleted >= 30) {
          console.warn(`[Worker] User ${userId} has reached the daily limit of 30 tasks`);
          return new Response("Daily task limit reached! Check back tomorrow.", { status: 400 });
        }

        if (lastClaimTimeStr) {
          const elapsedSecs = Math.floor((Date.now() - new Date(lastClaimTimeStr).getTime()) / 1000);
          if (elapsedSecs < 30) {
            console.warn(`[Worker] User ${userId} requested task during cooldown (${elapsedSecs}s elapsed)`);
            return new Response("Cooldown active. Please wait 30 seconds between ads.", { status: 400 });
          }
        }

        // 4. Prevent duplicate rewards using unique ID
        const eventId = url.searchParams.get("eventid") || url.searchParams.get("clickid") || url.searchParams.get("transaction_id") || url.searchParams.get("id") || url.searchParams.get("hash") || "";
        const rewardDocId = eventId ? `event_${eventId}` : `user_${userId}_${Math.floor(Date.now() / 3000)}`;
        
        const checkRewardUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/adsgram_rewards/${rewardDocId}`;
        const rewardCheckRes = await fetch(checkRewardUrl, {
          headers: {
            "Authorization": `Bearer ${accessToken}`
          }
        });
        if (rewardCheckRes.status === 200) {
          console.warn(`[Worker] Duplicate reward callback detected: ${rewardDocId}`);
          return new Response("Duplicate reward callback ignored", { status: 200 });
        }

        // 5. Calculate new reward values
        const newTokenBalance = (user.tokenBalance || 0) + 40;
        const newProgress = Math.min(30, (user.adsgramProgress || 0) + 1);
        const newDailyCompleted = currentDailyCompleted + 1;
        const lastClaimTime = new Date().toISOString();
        const adsgramCompletedTasks = user.adsgramCompletedTasks || [];
        const updatedTasks = [...adsgramCompletedTasks, rewardDocId];
        const totalCompletedCount = (user.adsgramCompletedCount || 0) + 1;

        console.log(`[Worker] Adding 40 NexTokens to user ${userId}. Balance: ${user.tokenBalance || 0} -> ${newTokenBalance}`);

        // 6. Update/Patch User Document in Firestore
        const userPatchUrl = `${firestoreUserUrl}?updateMask.fieldPaths=tokenBalance&updateMask.fieldPaths=adsgramProgress&updateMask.fieldPaths=adsgramDailyCompletedCount&updateMask.fieldPaths=adsgramLastClaimTime&updateMask.fieldPaths=adsgramLastRewardTime&updateMask.fieldPaths=adsgramCompletedTasks&updateMask.fieldPaths=adsgramCompletedCount&updateMask.fieldPaths=adsgramTaskProgress&updateMask.fieldPaths=adsgramTaskConfirmed`;

        const userPayload = {
          fields: {
            tokenBalance: toFirestoreValue(newTokenBalance),
            adsgramProgress: toFirestoreValue(newProgress),
            adsgramDailyCompletedCount: toFirestoreValue(newDailyCompleted),
            adsgramLastClaimTime: toFirestoreValue(lastClaimTime),
            adsgramLastRewardTime: toFirestoreValue(lastClaimTime),
            adsgramCompletedTasks: toFirestoreValue(updatedTasks),
            adsgramCompletedCount: toFirestoreValue(totalCompletedCount),
            adsgramTaskProgress: toFirestoreValue("idle"),
            adsgramTaskConfirmed: toFirestoreValue(true)
          }
        };

        const userPatchRes = await fetch(userPatchUrl, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
          },
          body: JSON.stringify(userPayload)
        });

        if (!userPatchRes.ok) {
          const errMsg = await userPatchRes.text();
          console.error(`[Worker] User patch failed:`, errMsg);
          return new Response("Database update failed", { status: 500 });
        }

        // 7. Store Reward History Event Document to prevent duplicates
        const rewardHistoryUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/adsgram_rewards/${rewardDocId}`;
        const rewardPayload = {
          fields: {
            telegramId: toFirestoreValue(userId),
            timestamp: toFirestoreValue(lastClaimTime),
            rewardSource: toFirestoreValue("AdsGram"),
            status: toFirestoreValue("success"),
            tokenAmount: toFirestoreValue(40)
          }
        };
        await fetch(rewardHistoryUrl, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
          },
          body: JSON.stringify(rewardPayload)
        });

        // 8. Create Notification Document for User
        const notifId = `notif_user_${userId}_${Date.now()}`;
        const notifUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/notifications/${notifId}`;
        const notifPayload = {
          fields: {
            id: toFirestoreValue(notifId),
            userId: toFirestoreValue(userId),
            title: toFirestoreValue("AdsGram Reward Received! ⚡"),
            message: toFirestoreValue(`You completed an AdsGram ad and received +40 NexToken! Your progress has increased to ${newProgress}/30.`),
            read: toFirestoreValue(false),
            createdAt: toFirestoreValue(lastClaimTime)
          }
        };
        await fetch(notifUrl, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${accessToken}`
          },
          body: JSON.stringify(notifPayload)
        });

        // 9. Process Referrer Commission (10% = 4 NexToken)
        if (user.referredBy) {
          const referrerId = user.referredBy;
          const referrerUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/users/${referrerId}`;
          const referrerRes = await fetch(referrerUrl, {
            headers: { "Authorization": `Bearer ${accessToken}` }
          });

          if (referrerRes.status === 200) {
            const referrerDoc = await referrerRes.json();
            const referrer = parseFirestoreDoc(referrerDoc);

            const commissionAmount = 4;
            const newReferrerTokenBalance = (referrer.tokenBalance || 0) + commissionAmount;
            const newReferrerTokenCommission = (referrer.referralTokenCommission || 0) + commissionAmount;

            // Update referrer user profile
            const referrerPatchUrl = `${referrerUrl}?updateMask.fieldPaths=tokenBalance&updateMask.fieldPaths=referralTokenCommission`;
            await fetch(referrerPatchUrl, {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
              },
              body: JSON.stringify({
                fields: {
                  tokenBalance: toFirestoreValue(newReferrerTokenBalance),
                  referralTokenCommission: toFirestoreValue(newReferrerTokenCommission)
                }
              })
            });

            // Update/Create referral detail record
            const referralId = `${referrerId}_${userId}`;
            const referralUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/referrals/${referralId}`;
            const referralGetRes = await fetch(referralUrl, {
              headers: { "Authorization": `Bearer ${accessToken}` }
            });

            if (referralGetRes.status === 200) {
              const referralDoc = await referralGetRes.json();
              const referral = parseFirestoreDoc(referralDoc);
              const currentTotal = referral.totalNextokenEarned || 0;
              const currentComm = referral.commissionEarned || 0;

              const referralPatchUrl = `${referralUrl}?updateMask.fieldPaths=totalNextokenEarned&updateMask.fieldPaths=commissionEarned`;
              await fetch(referralPatchUrl, {
                method: "PATCH",
                headers: {
                  "Content-Type": "application/json",
                  "Authorization": `Bearer ${accessToken}`
                },
                body: JSON.stringify({
                  fields: {
                    totalNextokenEarned: toFirestoreValue(currentTotal + 40),
                    commissionEarned: toFirestoreValue(currentComm + commissionAmount)
                  }
                })
              });
            } else {
              // Create new referral entry
              await fetch(referralUrl, {
                method: "PATCH",
                headers: {
                  "Content-Type": "application/json",
                  "Authorization": `Bearer ${accessToken}`
                },
                body: JSON.stringify({
                  fields: {
                    id: toFirestoreValue(referralId),
                    referrerId: toFirestoreValue(referrerId),
                    referredId: toFirestoreValue(userId),
                    referredUserId: toFirestoreValue(userId),
                    referredUsername: toFirestoreValue(user.username || ""),
                    referredName: toFirestoreValue(`${user.firstName || ""} ${user.lastName || ""}`),
                    status: toFirestoreValue(user.referralStatus || "pending"),
                    joinRewardPaid: toFirestoreValue(true),
                    verifiedRewardPaid: toFirestoreValue(false),
                    totalNextokenEarned: toFirestoreValue(40),
                    commissionEarned: toFirestoreValue(commissionAmount),
                    createdAt: toFirestoreValue(new Date().toISOString())
                  }
                })
              });
            }

            // Write notification for referrer
            const refNotifId = `notif_ref_${referrerId}_${Date.now()}`;
            const refNotifUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/notifications/${refNotifId}`;
            await fetch(refNotifUrl, {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${accessToken}`
              },
              body: JSON.stringify({
                fields: {
                  id: toFirestoreValue(refNotifId),
                  userId: toFirestoreValue(referrerId),
                  title: toFirestoreValue("Referral Commission Received! 🤝"),
                  message: toFirestoreValue(`You earned +4 NexToken (10% commission) because your referral @${user.username || 'user'} completed an AdsGram task!`),
                  read: toFirestoreValue(false),
                  createdAt: toFirestoreValue(lastClaimTime)
                }
              })
            });
          }
        }

        console.log(`[Worker] Successfully finished processing reward callback for user: ${userId}`);
        return new Response("OK", { status: 200 });

      } catch (err) {
        console.error("[Worker Error]", err);
        return new Response(`Worker Error: ${err.message}`, { status: 500 });
      }
    }

    // Health check endpoint
    if (url.pathname === "/api/health") {
      return new Response(JSON.stringify({ status: "ok", time: new Date().toISOString() }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }

    return new Response("Not Found", { status: 404 });
  }
};

/**
 * Web Crypto helper functions for JWT generation & signing
 */
function pemToArrayBuffer(pem) {
  const pemHeader = "-----BEGIN PRIVATE KEY-----";
  const pemFooter = "-----END PRIVATE KEY-----";
  
  let cleanPem = pem.replace(/\\n/g, "\n").trim();
  cleanPem = cleanPem
    .replace(pemHeader, "")
    .replace(pemFooter, "")
    .replace(/\s+/g, "");
    
  const binary = atob(cleanPem);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

function stringToBase64Url(str) {
  return btoa(unescape(encodeURIComponent(str)))
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function arrayBufferToBase64Url(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

async function getGoogleAuthToken(serviceAccount) {
  const privateKeyPem = serviceAccount.private_key;
  const clientEmail = serviceAccount.client_email;
  
  const keyBuffer = pemToArrayBuffer(privateKeyPem);
  const cryptoKey = await crypto.subtle.importKey(
    "pkcs8",
    keyBuffer,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: { name: "SHA-256" },
    },
    false,
    ["sign"]
  );
  
  const header = {
    alg: "RS256",
    typ: "JWT"
  };
  
  const nowSecs = Math.floor(Date.now() / 1000);
  const payload = {
    iss: clientEmail,
    scope: "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token",
    exp: nowSecs + 3600,
    iat: nowSecs
  };
  
  const headerBase64 = stringToBase64Url(JSON.stringify(header));
  const payloadBase64 = stringToBase64Url(JSON.stringify(payload));
  const tokenInput = `${headerBase64}.${payloadBase64}`;
  
  const encoder = new TextEncoder();
  const tokenInputBuffer = encoder.encode(tokenInput);
  
  const signatureBuffer = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    tokenInputBuffer
  );
  
  const signatureBase64 = arrayBufferToBase64Url(signatureBuffer);
  const jwt = `${tokenInput}.${signatureBase64}`;
  
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt
    })
  });
  
  if (!tokenResponse.ok) {
    const errorText = await tokenResponse.text();
    throw new Error(`Google OAuth exchange failed: ${errorText}`);
  }
  
  const tokenData = await tokenResponse.json();
  return tokenData.access_token;
}

/**
 * Firestore Document Parser/Formatter helpers
 */
function parseFirestoreValue(value) {
  if (!value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return parseInt(value.integerValue, 10);
  if ('doubleValue' in value) return parseFloat(value.doubleValue);
  if ('booleanValue' in value) return value.booleanValue;
  if ('arrayValue' in value) {
    const vals = value.arrayValue.values || [];
    return vals.map(v => parseFirestoreValue(v));
  }
  if ('mapValue' in value) {
    const mapObj = {};
    const fields = value.mapValue.fields || {};
    for (const k of Object.keys(fields)) {
      mapObj[k] = parseFirestoreValue(fields[k]);
    }
    return mapObj;
  }
  return null;
}

function parseFirestoreDoc(doc) {
  const fields = doc.fields || {};
  const result = {};
  for (const k of Object.keys(fields)) {
    result[k] = parseFirestoreValue(fields[k]);
  }
  return result;
}

function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === "string") return { stringValue: val };
  if (typeof val === "number") {
    if (Number.isInteger(val)) {
      return { integerValue: val.toString() };
    } else {
      return { doubleValue: val };
    }
  }
  if (typeof val === "boolean") return { booleanValue: val };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.map(item => toFirestoreValue(item))
      }
    };
  }
  if (typeof val === "object") {
    const fields = {};
    for (const k of Object.keys(val)) {
      fields[k] = toFirestoreValue(val[k]);
    }
    return { mapValue: { fields } };
  }
  return null;
}
