require("dotenv").config();

const express = require("express");
const { cert, initializeApp } = require("firebase-admin/app");
const { getDatabase } = require("firebase-admin/database");
const { getAuth } = require("firebase-admin/auth");
const { getMessaging } = require("firebase-admin/messaging");

const Stripe = require("stripe");

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const app = express();
app.get("/", (req, res) => {
    res.send("Smart Parking Payment Backend is running.");
});
// =====================================================
// FIREBASE CONNECTION
// =====================================================

const serviceAccount = process.env.FIREBASE_SERVICE_ACCOUNT
    ? JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)
    : require("./serviceAccountKey.json");

const firebaseApp = initializeApp({
    credential: cert(serviceAccount),
    databaseURL: "https://smartparkingemployeeapp-default-rtdb.asia-southeast1.firebasedatabase.app"
});

const db = getDatabase(firebaseApp);
const auth = getAuth(firebaseApp);
const messaging = getMessaging(firebaseApp);

// SEND PUSH NOTIFICATION TO EMPLOYEE
async function sendEmployeePush(employeeUID, title, body) {
    try {
        const tokenSnapshot = await db
            .ref(`employees/${employeeUID}/fcmToken`)
            .once("value");

        const token = tokenSnapshot.val();

        if (!token) {
            console.log("No FCM token found for:", employeeUID);
            return false;
        }

        await messaging.send({
            token: token,
            notification: {
                title: title,
                body: body
            },
            android: {
                priority: "high"
            }
        });

        console.log("PUSH NOTIFICATION SENT:", employeeUID);
        return true;

    } catch (error) {
        console.error("PUSH NOTIFICATION ERROR:", error.message);
        return false;
    }
}

// CHECK FOR EXPIRED PARKING PERMITS
async function checkExpiredPermits() {
    try {
        const today = getMalaysiaDate();

        const snapshot = await db.ref("employees").once("value");
        const employees = snapshot.val() || {};

        for (const [employeeUID, employee] of Object.entries(employees)) {

            if (typeof employee.expiryDate !== "string") continue;

            // Normalise dates such as 2026-11-8
            const parts = employee.expiryDate.split("-");

            if (parts.length !== 3) continue;

            const expiryDate =
                `${parts[0]}-${parts[1].padStart(2, "0")}-${parts[2].padStart(2, "0")}`;

            if (!/^\d{4}-\d{2}-\d{2}$/.test(expiryDate)) continue;

            if (expiryDate >= today) continue;

            // Skip if notification was already sent for this expiry
            if (employee.expiryPushSentFor === expiryDate) continue;

            // Update permit status
            await db.ref(`employees/${employeeUID}/permitStatus`)
                .set("EXPIRED");

            const sent = await sendEmployeePush(
                employeeUID,
                "Parking Permit Expired",
                "Your monthly parking permit has expired. Please renew your permit."
            );

            // Record only successful notifications
            if (sent) {
                await db.ref(`employees/${employeeUID}/expiryPushSentFor`)
                    .set(expiryDate);
            }
        }

    } catch (error) {
        console.error("EXPIRY CHECK ERROR:", error.message);
    }
}
// =====================================================
// EMPLOYEE PAYMENT SETTINGS
// =====================================================

const EMPLOYEE_UID = "B3 9E 68 10";
const MONTHLY_FEE_SEN = 5000;


// =====================================================
// GET CURRENT MALAYSIA DATE
// =====================================================

function getMalaysiaDate()
{
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kuala_Lumpur",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(new Date());

    const values = {};

    for (const part of parts)
    {
        values[part.type] = part.value;
    }

    return `${values.year}-${values.month}-${values.day}`;
}


// =====================================================
// ADD ONE CALENDAR MONTH
// =====================================================

function addOneMonth(dateString)
{
    const [year, month, day] =
        dateString.split("-").map(Number);

    const nextMonth = month === 12 ? 1 : month + 1;

    
    const nextYear = month === 12 ? year + 1 : year;

    const lastDay = new Date(
        Date.UTC(nextYear, nextMonth, 0)
    ).getUTCDate();

    const finalDay = Math.min(day, lastDay);

    return `${nextYear}-${String(nextMonth).padStart(2, "0")}-${String(finalDay).padStart(2, "0")}`;
}




// =====================================================
// STRIPE WEBHOOK - RAW BODY
// =====================================================

app.post(
    "/webhook",
    express.raw({ type: "application/json" }),
    async (req, res) => {

        let event;

        // -------------------------------------------------
        // VERIFY STRIPE SIGNATURE
        // -------------------------------------------------

        try {
            const signature = req.headers["stripe-signature"];

            event = stripe.webhooks.constructEvent(
                req.body,
                signature,
                process.env.STRIPE_WEBHOOK_SECRET
            );

        } catch (error) {
            console.error(
                "Stripe webhook verification failed:",
                error.message
            );

            return res.status(400).send(
                `Webhook Error: ${error.message}`
            );
        }

        console.log("Verified Stripe event:", event.type);

        try {

            // -------------------------------------------------
            // ONLY PROCESS COMPLETED CHECKOUT SESSIONS
            // -------------------------------------------------

            if (event.type !== "checkout.session.completed") {
                return res.json({ received: true });
            }

            const session = event.data.object;

            if (session.payment_status !== "paid") {
                console.log("Payment is not completed yet.");
                return res.json({ received: true });
            }

            // -------------------------------------------------
            // VALIDATE PAYMENT
            // -------------------------------------------------

            if (
                session.mode !== "payment" ||
                session.amount_total !== MONTHLY_FEE_SEN ||
                session.currency !== "myr"
            ) {
                console.error("Payment amount or currency is incorrect.");

                return res.status(400).send(
                    "Invalid payment amount or currency"
                );
            }

            // -------------------------------------------------
            // STRIPE EVENT ID - DUPLICATE PROTECTION
            // -------------------------------------------------

            const timestamp = Date.now();

            const eventRef = db.ref(
                `processedStripeEvents/${event.id}`
            );

            // Claim this event before processing it.
            // A stale claim can be retried after 2 minutes.

            const claimResult = await eventRef.transaction(
                (current) => {

                    if (
                        current &&
                        (
                            current.status === "COMPLETED" ||
                            current.processedAt
                        )
                    ) {
                        return;
                    }

                    if (
                        current &&
                        current.status === "PROCESSING" &&
                        timestamp - (current.claimedAt || 0) < 120000
                    ) {
                        return;
                    }

                    return {
                        status: "PROCESSING",
                        claimedAt: timestamp,
                        checkoutSessionId: session.id
                    };
                },
                undefined,
                false
            );

            // -------------------------------------------------
            // CHECK WHETHER THIS EVENT WAS ALREADY PROCESSED
            // -------------------------------------------------

            if (!claimResult.committed) {

                const existingEvent =
                    await eventRef.once("value");

                const existingData = existingEvent.val();

                if (
                    existingData &&
                    (
                        existingData.status === "COMPLETED" ||
                        existingData.processedAt
                    )
                ) {
                    console.log("Duplicate Stripe event ignored.");

                    return res.json({
                        received: true,
                        duplicate: true
                    });
                }

                console.log("Stripe event is already being processed.");

                return res.status(500).send(
                    "Payment event is currently being processed. Retry later."
                );
            }

            // -------------------------------------------------
            // READ ONLY THE EMPLOYEE RECORD
            // -------------------------------------------------

            const employeeRef = db
                .ref("employees")
                .child(EMPLOYEE_UID);

            const employeeSnapshot =
                await employeeRef.once("value");

            if (!employeeSnapshot.exists()) {

                console.error("Employee record not found.");

                await eventRef.remove();

                return res.status(500).send(
                    "Employee record not found"
                );
            }

            const employee = employeeSnapshot.val();

            const today = getMalaysiaDate();

            // -------------------------------------------------
            // PREVENT REPEATING AN ALREADY APPLIED PAYMENT
            // -------------------------------------------------

            const alreadyApplied =
                employee.lastProcessedStripeEventId === event.id;

            let newExpiryDate = employee.expiryDate;

            if (!alreadyApplied) {

                const isActive =
                    employee.permitStatus === "ACTIVE" &&
                    typeof employee.expiryDate === "string" &&
                    employee.expiryDate >= today;

                const baseDate = isActive
                    ? employee.expiryDate
                    : today;

                newExpiryDate = addOneMonth(baseDate);
            }

            // -------------------------------------------------
            // CREATE PAYMENT NOTIFICATION
            // -------------------------------------------------

            const notificationKey = `payment_${event.id}`;

            const notification = {
                employeeUID: EMPLOYEE_UID,
                type: "PAYMENT_SUCCESS",
                message: "Your RM50 monthly parking payment was successful. Your permit is now active.",
                date: today,
                timestamp: timestamp
            };

            // -------------------------------------------------
            // UPDATE ONLY REQUIRED FIREBASE PATHS
            // -------------------------------------------------

            const updates = {};

            if (!alreadyApplied) {

                updates[
                    `employees/${EMPLOYEE_UID}/paymentStatus`
                ] = "PAID";

                updates[
                    `employees/${EMPLOYEE_UID}/permitStatus`
                ] = "ACTIVE";

                updates[
                    `employees/${EMPLOYEE_UID}/expiryDate`
                ] = newExpiryDate;

                updates[
                    `employees/${EMPLOYEE_UID}/lastPaymentDate`
                ] = today;

                updates[
                    `employees/${EMPLOYEE_UID}/updatedAt`
                ] = timestamp;

                updates[
                    `employees/${EMPLOYEE_UID}/lastProcessedStripeEventId`
                ] = event.id;
            }

            // Create or recover the notification.
            updates[
                `notifications/${notificationKey}`
            ] = notification;

            // Mark the Stripe event as completed.
            updates[
                `processedStripeEvents/${event.id}`
            ] = {
                status: "COMPLETED",
                checkoutSessionId: session.id,
                processedAt: timestamp
            };

            // One atomic update. Other Firebase paths are untouched.
            await db.ref().update(updates);

            // SEND PAYMENT SUCCESS PUSH NOTIFICATION
            const paymentPushSent = await sendEmployeePush(
                EMPLOYEE_UID,
                "Payment Successful",
                "Your RM50 monthly parking payment was successful. Your permit is now active."
            );

            console.log("PAYMENT SUCCESS PUSH SENT:", paymentPushSent);
            
            // -------------------------------------------------
            // SUCCESS LOG
            // -------------------------------------------------

            console.log("--------------------------------");
            console.log("PAYMENT SUCCESSFUL");
            console.log("Employee:", EMPLOYEE_UID);
            console.log("Amount: RM50");
            console.log("Payment Status: PAID");
            console.log("Permit Status: ACTIVE");
            console.log("New Expiry:", newExpiryDate);
            console.log("--------------------------------");

            return res.json({
                received: true,
                paymentProcessed: true
            });

        } catch (error) {

            console.error(
                "Payment processing error:",
                error.message
            );

            return res.status(500).send(
                "Payment processing failed"
            );
        }
    }
);


// =====================================================
// EXPRESS JSON MIDDLEWARE
// =====================================================

app.use(express.json());

// =====================================================
// RECEIVE PARKING SLOT UPDATES FROM NODEMCU
// =====================================================

app.post("/parking/update", async (req, res) => {

        res.on("finish", () => {
        console.log("PARKING RESPONSE FINISHED:", res.statusCode);
    });

    res.on("close", () => {
        if (!res.writableFinished) {
            console.log("PARKING RESPONSE CLOSED BEFORE FINISH");
        }
    });

    try {
        // Verify the NodeMCU device secret
        const deviceSecret = process.env.PARKING_DEVICE_SECRET;
        const receivedSecret = req.headers["x-device-secret"];

        if (!deviceSecret || receivedSecret !== deviceSecret) {
            return res.status(401).json({
                success: false,
                message: "Device authentication failed."
            });
        }

        const slots = req.body.slots;

        // Require exactly six valid sensor values
        if (
            !Array.isArray(slots) ||
            slots.length !== 6 ||
            !slots.every(value => value === 0 || value === 255)
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid parking slot data."
            });
        }

        const timestamp = Date.now();
        const updates = {};

        for (let i = 0; i < 6; i++) {
            const slotNumber = i + 1;

            updates[`parking/slot${slotNumber}/status`] =
                slots[i] === 255 ? "OCCUPIED" : "AVAILABLE";
        }

        updates["parking/lastUpdated"] = timestamp;

        // Update only the six slot statuses and last-updated time
        const firebaseStart = Date.now();

        await db.ref().update(updates);

        const firebaseTime = Date.now() - firebaseStart;

        console.log("FIREBASE PARKING WRITE TIME:", firebaseTime, "ms");
        

        console.log("PARKING UPDATE COMPLETED:", new Date().toISOString());

        

        console.log("Parking slots updated:", slots);

        return res.json({
            success: true,
            message: "Parking slots updated successfully."
        });

    } catch (error) {
        console.error("Parking update error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to update parking slots."
        });
    }
});


// =====================================================
// RECEIVE SMOKE STATUS FROM NODEMCU
// =====================================================


app.post("/safety/update", async (req, res) => {
    try {
        const deviceSecret = process.env.PARKING_DEVICE_SECRET;
        const receivedSecret = req.headers["x-device-secret"];

        if (!deviceSecret || receivedSecret !== deviceSecret) {
            return res.status(401).json({
                success: false,
                message: "Device authentication failed."
            });
        }

        const alertStatus = req.body.alertStatus;

        if (
            alertStatus !== "NORMAL" &&
            alertStatus !== "DETECTED"
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid smoke status."
            });
        }

        // Check the previous smoke status
        const previousSnapshot = await db
            .ref("safety/alertStatus")
            .once("value");

        const previousStatus = previousSnapshot.val();

        // Prepare Firebase updates
        const updates = {};

        updates["safety/alertStatus"] = alertStatus;

        let notificationCreated = false;

        // Create a notification only when smoke is
        // detected for the first time in this incident
        if (
            alertStatus === "DETECTED" &&
            previousStatus !== "DETECTED"
        ) {
            const notificationRef = db.ref("notifications").push();

            const timestamp = Date.now();

            updates[`notifications/${notificationRef.key}`] = {
                employeeUID: EMPLOYEE_UID,
                type: "SMOKE_DETECTED",
                message: "Smoke detected in the parking area. Please check immediately.",
                date: getMalaysiaDate(),
                timestamp: timestamp
            };

            notificationCreated = true;
        }

        // Save the smoke status and notification together
        await db.ref().update(updates);

        // SEND SMOKE DETECTED PUSH NOTIFICATION
        if (notificationCreated) {
            const smokePushSent = await sendEmployeePush(
                EMPLOYEE_UID,
                "Smoke Detected",
                "Smoke detected in the parking area. Please check immediately."
            );

            console.log("SMOKE PUSH NOTIFICATION SENT:", smokePushSent);
        }

        console.log("Smoke status updated:", alertStatus);
        console.log("Smoke notification created:", notificationCreated);

        return res.json({
            success: true,
            message: "Smoke status updated successfully.",
            alertStatus: alertStatus,
            notificationCreated: notificationCreated
        });

    } catch (error) {
        console.error("Smoke update error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to update smoke status."
        });
    }
});


// =====================================================
// CHECK EMPLOYEE PERMIT FOR BARRIER GATE
// =====================================================

app.post("/gate/check", async (req, res) => {
    try {
        console.log("========== GATE CHECK STARTED ==========");
        console.log("Received employee UID:", req.body.employeeUID);
        // Verify NodeMCU device secret
        const deviceSecret = process.env.PARKING_DEVICE_SECRET;
        const receivedSecret = req.headers["x-device-secret"];

        if (!deviceSecret || receivedSecret !== deviceSecret) {
            return res.status(401).json({
                success: false,
                allowed: false,
                reason: "DEVICE_AUTHENTICATION_FAILED"
            });
        }

        // Get employee RFID UID
        const employeeUID = req.body.employeeUID;

        if (
            typeof employeeUID !== "string" ||
            !employeeUID.trim()
        ) {
            return res.status(400).json({
                success: false,
                allowed: false,
                reason: "INVALID_EMPLOYEE_ID"
            });
        }

        // Read latest employee record from Firebase
        const employeeSnapshot = await db
            .ref("employees")
            .child(employeeUID.trim())
            .once("value");

        if (!employeeSnapshot.exists()) {
            return res.json({
                success: true,
                allowed: false,
                reason: "EMPLOYEE_NOT_FOUND"
            });
        }

        const employee = employeeSnapshot.val();
        const today = getMalaysiaDate();

        console.log("GATE EMPLOYEE FOUND:", employeeSnapshot.exists());
        console.log("GATE PAYMENT STATUS:", employee.paymentStatus);
        console.log("GATE PERMIT STATUS:", employee.permitStatus);
        console.log("GATE EXPIRY DATE:", employee.expiryDate);
        console.log("GATE TODAY DATE:", today);

        const paymentValid = employee.paymentStatus === "PAID";

        const permitValid =
            paymentValid &&
            employee.permitStatus === "ACTIVE" &&
            typeof employee.expiryDate === "string" &&
            /^\d{4}-\d{2}-\d{2}$/.test(employee.expiryDate) &&
            employee.expiryDate >= today;

        console.log("GATE PERMIT VALID:", permitValid);

        if (!permitValid) {
            return res.json({
                success: true,
                allowed: false,
                reason: !paymentValid
                    ? "PAYMENT_UNPAID"
                    : "PERMIT_EXPIRED"
            });
        }
    
        console.log("GATE ACCESS GRANTED");
        
        // Permit is valid
        return res.json({
            success: true,
            allowed: true,
            permitStatus: employee.permitStatus,
            expiryDate: employee.expiryDate
        });

    } catch (error) {
        console.error("Gate permit check error:", error.message);

        return res.status(500).json({
            success: false,
            allowed: false,
            reason: "SERVER_ERROR"
        });
    }
});


// =====================================================
// EMPLOYEE LOGIN
// =====================================================

app.post("/login", async (req, res) => {

    try {
        console.log("LOGIN BODY KEYS:", Object.keys(req.body || {}));
        console.log("EMPLOYEE ID TYPE:", typeof req.body?.employeeId);
        console.log("PASSWORD TYPE:", typeof req.body?.password);
        const { employeeId, password } = req.body;

        // Check required fields
        if (
            typeof employeeId !== "string" ||
            typeof password !== "string" ||
            !employeeId.trim() ||
            !password
        ) {
            return res.status(400).json({
                success: false,
                message: "Employee ID and password are required."
            });
        }

        // Find employee in Firebase Realtime Database
        const employeeUID = employeeId.trim();

        const employeeSnapshot = await db
            .ref("employees")
            .child(employeeUID)
            .once("value");

        if (!employeeSnapshot.exists()) {
            return res.status(401).json({
                success: false,
                message: "Invalid Employee ID or password."
            });
        }

        const employee = employeeSnapshot.val();

        // Read the shared workplace parking information
        const parkingSnapshot = await db
            .ref("parking")
            .once("value");

        const parking = parkingSnapshot.val() || {};
        
        // Get the employee's registered login email
        if (!employee.loginEmail) {
            return res.status(400).json({
                success: false,
                message: "Employee login account is not configured."
            });
        }

        // Check Firebase Web API Key
        if (!process.env.FIREBASE_WEB_API_KEY) {
            console.error("Firebase Web API Key is missing.");

            return res.status(500).json({
                success: false,
                message: "Login service is not configured."
            });
        }

        // Verify password using Firebase Authentication
        const authResponse = await fetch(
            `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${process.env.FIREBASE_WEB_API_KEY}`,
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    email: employee.loginEmail,
                    password: password,
                    returnSecureToken: true
                })
            }
        );

        const authData = await authResponse.json();

        if (!authResponse.ok) {
            console.log("Employee login was unsuccessful.");

            return res.status(401).json({
                success: false,
                message: "Invalid Employee ID or password."
            });
        }

        // Return employee information after successful login
        return res.json({
            success: true,
            message: "Login successful.",

            idToken: authData.idToken,
            refreshToken: authData.refreshToken,
            expiresIn: authData.expiresIn,

            employee: {
                employeeId: employeeUID,
                name: employee.name,
                monthlyFee: employee.monthlyFee,
                paymentStatus: employee.paymentStatus,
                permitStatus: employee.permitStatus,
                expiryDate: employee.expiryDate,
                parking: parking
            }
        });

    } catch (error) {

        console.error("Login error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to process login."
        });
    }
});

// =====================================================
// AUTHENTICATE EMPLOYEE
// =====================================================

async function verifyEmployee(req, res, next) {
    try {
        const header = req.headers.authorization;

        if (!header || !header.startsWith("Bearer ")) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        const token = header.split(" ")[1];

        const decodedToken = await auth.verifyIdToken(token);

        const employeeSnapshot = await db
            .ref("employees")
            .orderByChild("loginEmail")
            .equalTo(decodedToken.email)
            .limitToFirst(1)
            .once("value");

        if (!employeeSnapshot.exists()) {
            return res.status(403).json({
                success: false,
                message: "Employee account not found."
            });
        }

        const employeeUID = Object.keys(employeeSnapshot.val())[0];

        req.employeeUID = employeeUID;

        next();

    } catch (error) {
        console.error("Authentication error:", error.message);

        return res.status(401).json({
            success: false,
            message: "Invalid or expired login."
        });
    }
}

// =====================================================
// REGISTER EMPLOYEE FCM TOKEN
// =====================================================

app.post("/fcm/register", verifyEmployee, async (req, res) => {
    try {
        const token = req.body.token;

        if (typeof token !== "string" || !token.trim()) {
            return res.status(400).json({
                success: false,
                message: "FCM token is required."
            });
        }

        await db.ref(`employees/${req.employeeUID}/fcmToken`)
            .set(token.trim());

        console.log("FCM TOKEN REGISTERED FOR EMPLOYEE:",
            req.employeeUID);

        return res.json({
            success: true,
            message: "FCM token registered successfully."
        });

    } catch (error) {
        console.error("FCM registration error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to register FCM token."
        });
    }
});

// =====================================================
// GET PARKING STATUS
// =====================================================


app.get("/parking", verifyEmployee, async (req, res) => {
    try {
        // Get the latest employee information from Firebase
        const employeeSnapshot = await db
            .ref("employees")
            .child(req.employeeUID)
            .once("value");

        if (!employeeSnapshot.exists()) {
            return res.status(404).json({
                success: false,
                message: "Employee record not found."
            });
        }

        const employee = employeeSnapshot.val();

        // Get the latest parking information
        const parkingSnapshot = await db
            .ref("parking")
            .once("value");

        return res.json({
            success: true,

            employee: {
                employeeId: req.employeeUID,
                name: employee.name,
                monthlyFee: employee.monthlyFee,
                paymentStatus: employee.paymentStatus,
                permitStatus: employee.permitStatus,
                expiryDate: employee.expiryDate
            },

            parking: parkingSnapshot.val() || {}
        });

    } catch (error) {
        console.error("Parking read error:", error.message);

        return res.status(500).json({
            success: false,
            message: "Unable to retrieve parking status."
        });
    }
});



// GET EMPLOYEE NOTIFICATIONS
app.get("/notifications", verifyEmployee, async (req, res) => {
  try {
    const snapshot = await db.ref("notifications").once("value");
    const allNotifications = snapshot.val() || {};

    const employeeNotifications = Object.entries(allNotifications)
      .filter(([key, notification]) =>
        notification &&
        notification.employeeUID === req.employeeUID
      )
      .map(([id, notification]) => ({
        id,
        ...notification
      }))
      .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0));

    return res.json({
      success: true,
      notifications: employeeNotifications.slice(0, 1)
    });

  } catch (error) {
    console.error("Notification read error:", error.message);

    return res.status(500).json({
      success: false,
      message: "Unable to retrieve notifications."
    });
  }
});


// =====================================================
// SERVER
// =====================================================

const PORT = process.env.PORT || 4242;

// CHECK EXPIRED PERMITS EVERY 1 MINUTE
setInterval(() => {
    checkExpiredPermits();
}, 60 * 1000);

// RUN ONCE WHEN SERVER STARTS
checkExpiredPermits();


app.listen(PORT, async () => 
{
    console.log("================================");
    console.log("Smart Parking Payment Backend");
    console.log("Server running on port " + PORT);
    console.log("================================");

    try {
        const snapshot = await db
            .ref("employees")
            .child(EMPLOYEE_UID)
            .once("value");

        console.log("FIREBASE EMPLOYEE CHECK:", snapshot.exists());
        console.log("FIREBASE EMPLOYEE DATA:", snapshot.val());

        // NEW ROOT DATABASE TEST
        const rootSnapshot = await db.ref("/").once("value");

        console.log("ROOT DATABASE EXISTS:", rootSnapshot.exists());
        console.log("ROOT EMPLOYEES:", rootSnapshot.child("employees").val());

    } catch (error) {
        console.error("FIREBASE READ ERROR:", error.message);
    }
});
