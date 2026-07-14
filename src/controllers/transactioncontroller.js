const User = require('../models/user.js');
const Transaction = require('../models/transaction.model.js');
const Budget = require('../models/budget.model.js');
const { sendNotification } = require("../utils/notification.js");
const admin = require('firebase-admin');
const db = admin.firestore();

const getCurrentMonthYear = () => {
  const date = new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
};

const getUserByEmail = async (email) => {
  try {
    const normalizedEmail = email?.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return { uid: null, fcmToken: null };
    }
    return {
      uid: user.firebaseUid ?? null,
      fcmToken: user.fcmToken ?? null,
    };
  } catch (err) {
    return { uid: null, fcmToken: null };
  }
};

const saveNotificationToFirestore = async (uid, notificationData) => {
  if (!uid) return;
  try {
    await db.collection('notifications').doc(uid).collection('items').add({
      ...notificationData,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error('[Firestore] Failed to save notification:', err.message);
  }
};

const checkAndSendBudgetAlert = async (budget, newSpent, email, sendPush = true) => {
  if (!budget.alertsEnabled || budget.alertSent) return;

  const threshold = (budget.alertThreshold / 100) * budget.limitAmount;

  if (newSpent >= threshold) {
    const budgetType = budget.category ? `${budget.category} category` : 'overall';
    const percentageUsed = Math.round((newSpent / budget.limitAmount) * 100);
    const { uid, fcmToken } = await getUserByEmail(email);

    const notificationData = {
      type: 'budget_alert',
      title: '💰 Budget Alert!',
      body: `You've used ${percentageUsed}% of your ${budgetType} budget (Rs. ${newSpent.toFixed(2)} of Rs. ${budget.limitAmount})`,
      isRead: false,
      metadata: {
        budgetId: budget._id.toString(),
        category: budget.category || 'overall',
        spent: String(newSpent),
        limit: String(budget.limitAmount),
      },
    };

    await saveNotificationToFirestore(uid, notificationData);

    if (sendPush && fcmToken) {
      try {
        await sendNotification({
          token: fcmToken,
          ...notificationData,
        });
      } catch (notifErr) {
        console.error('[BudgetAlert] FCM failed:', notifErr.message);
      }
    }

    await Budget.findByIdAndUpdate(budget._id, { $set: { alertSent: true } });
  }
};

const resetAlertSentIfNewMonth = async (budget, currentMonthYear) => {
  if (budget.alertSentMonth && budget.alertSentMonth !== currentMonthYear) {
    await Budget.findByIdAndUpdate(budget._id, {
      $set: { alertSent: false, alertSentMonth: currentMonthYear },
    });
    return { ...budget.toObject(), alertSent: false };
  }
  return budget.toObject();
};

const updateBudgetsForTransaction = async (email, category, amount, isIncome, transactionNotification) => {
  if (isIncome) {
    const { fcmToken } = await getUserByEmail(email);
    if (fcmToken && transactionNotification) {
      try {
        await sendNotification({
          token: fcmToken,
          ...transactionNotification,
        });
      } catch (err) {
        console.error('[Income Notification] FCM failed:', err.message);
      }
    }
    return;
  }

  const normalizedEmail = email.toLowerCase().trim();
  const budgetMonth = getCurrentMonthYear();

  try {
    const overallBudget = await Budget.findOne({
      email: normalizedEmail,
      monthYear: budgetMonth,
      category: null,
    });

    if (overallBudget) {
      const freshOverall = await resetAlertSentIfNewMonth(overallBudget, budgetMonth);
      const result = await Budget.findByIdAndUpdate(
        overallBudget._id,
        {
          $inc: { spent: amount },
          $set: { alertSentMonth: budgetMonth },
        },
        { new: true }
      );
      await checkAndSendBudgetAlert(freshOverall, result.spent, normalizedEmail, false);
    }

    const categoryBudget = await Budget.findOne({
      email: normalizedEmail,
      monthYear: budgetMonth,
      category,
    });

    if (categoryBudget) {
      const freshCategory = await resetAlertSentIfNewMonth(categoryBudget, budgetMonth);
      const result = await Budget.findByIdAndUpdate(
        categoryBudget._id,
        {
          $inc: { spent: amount },
          $set: { alertSentMonth: budgetMonth },
        },
        { new: true }
      );
      await checkAndSendBudgetAlert(freshCategory, result.spent, normalizedEmail, false);
    }

    const { fcmToken } = await getUserByEmail(email);
    if (fcmToken && transactionNotification) {
      try {
        await sendNotification({
          token: fcmToken,
          ...transactionNotification,
        });
      } catch (err) {
        console.error('[Transaction Push] FCM failed:', err.message);
      }
    }
  } catch (error) {
    console.error('[updateBudgets] Error:', error.message);
  }
};

exports.addTransaction = async (req, res) => {
  try {
    const { title, amount, category, emoji, isIncome, email } = req.body;
    const normalizedEmail = email?.trim().toLowerCase();

    if (!normalizedEmail) {
      return res.status(400).json({ message: "User email is required" });
    }

    const newTransaction = new Transaction({
      title, amount, category, emoji, isIncome,
      email: normalizedEmail,
    });

    const savedTransaction = await newTransaction.save();
    const { uid } = await getUserByEmail(normalizedEmail);

    const prefix = isIncome ? '💰 Income' : ' Expense';
    const sign = isIncome ? '+' : '-';

    const notificationData = {
      type: 'transaction',
      title: `${prefix} Added`,
      body: `${emoji ?? ''} ${title} — ${sign}Rs. ${amount}`.trim(),
      isRead: false,
      metadata: {
        transactionId: savedTransaction._id.toString(),
        category,
        amount: String(amount),
        isIncome: String(isIncome),
      },
    };

    await saveNotificationToFirestore(uid, notificationData);
    await updateBudgetsForTransaction(normalizedEmail, category, amount, isIncome, notificationData);

    res.status(201).json(savedTransaction);
  } catch (error) {
    console.error('[addTransaction] error:', error.message);
    if (!res.headersSent) {
      res.status(500).json({ message: "Database Error", details: error.message });
    }
  }
};

exports.getTransactions = async (req, res) => {
  try {
    const { email } = req.query;

    if (!email) {
      return res.status(400).json({ message: "Email parameter is required" });
    }

    const transactions = await Transaction.find({ email }).sort({ createdAt: -1 });
    res.status(200).json(transactions);
  } catch (error) {
    console.error('[getTransactions] error:', error.message);
    res.status(500).json({ message: "Server error", error: error.message });
  }
};