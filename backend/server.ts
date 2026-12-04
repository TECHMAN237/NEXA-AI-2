import "./server/env.js";
import express from "express";
import path from "path";
import fs from "fs";
import cors from "cors";
import { createServer as createViteServer } from "vite";
import { dbService } from "./server/db.js";
import { routeUserIntent, checkAndMemorize, chatWithNexa, chatWithXenaStream, chatWithXenaLive, generateAILinePlanning, reformulateReminder, transcribeAudioWithGemini, isConversationalText, isSimpleGreeting, generateConversationalResponse, synthesizeSpeechWithGemini, streamSpeechWithGemini, streamGeminiLiveTurn, formatTextForNaturalSpeech, prewarmGeminiLiveSessions } from "./server/gemini.js";
import { ServerActionEngine } from "./server/ServerActionEngine.js";
import { normalizeUserInput } from "./server/contextualNormalizer.js";
import { normalizeTimeString, extractTimeFromText } from "./utils/timeUtils.js";
import { parseFollowUpUpdate, parseEventFollowUpUpdate } from "./utils/reminderParser.js";
import { 
  classifyIdentityOrCapability, 
  generateAuthoritativeIdentityResponse, 
  XENA_OFFICIAL_IDENTITY, 
  XENA_CAPABILITY_REGISTRY 
} from "./server/XenaIdentity.js";
import {
  reminderController,
  planningController,
  studyController,
  eventController,
  actionController,
  notificationController
} from "./utils/container.js";
import { reminderScheduler } from "./services/ReminderScheduler.js";
import { getOrchestrator, verifyConfiguredModels } from "./orchestration/index.js";
import { getAIConfig } from "./providers/modelConfig.js";
import { attachNotificationScheduler, notificationScheduler } from "./services/NotificationScheduler.js";
import { notificationWorker } from "./jobs/NotificationWorker.js";
import { conversationStateStore } from "./memory/ConversationStateStore.js";
import { buildMetricsSnapshot } from "./observability/RequestTrace.js";
import { recentLogs } from "./observability/logStore.js";
import type { TurnResult } from "./orchestration/types.js";

// Global user session state (default to user-1 for instant friction-free UX)
let currentUserId = "user-1";

/** True when chat turns are handled by the Xena Intelligent Orchestration Engine (XENA_ORCHESTRATOR=off restores the previous pipeline). */
function orchestratorEnabled(): boolean {
  return getAIConfig().orchestratorEnabled;
}

/** Optional per-request hints sent by the client. Both are validated downstream. */
function turnHints(body: any): { clientTimezone?: string; clientTurnId?: string } {
  const timezone = typeof body?.timezone === "string" && body.timezone.length <= 64 ? body.timezone : undefined;
  const turnId = typeof body?.clientTurnId === "string" && body.clientTurnId.length <= 80 ? body.clientTurnId : undefined;
  return { clientTimezone: timezone, clientTurnId: turnId };
}

/** Sliding-window request limiter for the AI endpoints (per signed-in user, else per IP). */
const rateWindows = new Map<string, number[]>();
function rateLimited(req: express.Request): boolean {
  const limit = getAIConfig().rateLimitPerMinute;
  if (limit <= 0) return false;
  const key = currentUserId || req.ip || "anonymous";
  const now = Date.now();
  const recent = (rateWindows.get(key) || []).filter(t => now - t < 60_000);
  if (recent.length >= limit) {
    rateWindows.set(key, recent);
    return true;
  }
  recent.push(now);
  rateWindows.set(key, recent);
  return false;
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  const allowedOrigins = [
    'https://nexa-ai-2.vercel.app',
    'http://localhost:3000',
    'http://localhost:5173'
  ];

  app.use(cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (like mobile apps, curl, or same-origin)
      if (!origin) return callback(null, true);
      if (allowedOrigins.indexOf(origin) !== -1 || origin.endsWith('.vercel.app')) {
        return callback(null, true);
      }
      return callback(null, true); // Fallback allow to avoid unexpected blocking
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  }));

  // Enable JSON request body parsing with higher limit for audio base64 STT payload
  app.use(express.json({ limit: '25mb' }));

  // ==================== SPEECH-TO-TEXT API ====================
  app.post("/api/stt/transcribe", async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { audioBase64, mimeType } = req.body;
    if (!audioBase64) {
      return res.status(400).json({ error: "audioBase64 is required" });
    }

    try {
      const profile = dbService.getProfile(currentUserId);
      const profileName = profile?.full_name || 'Zialy';

      // Gather contextual terms (items, exams, courses, reminders)
      const contextTerms: string[] = ['CS-305'];
      try {
        const db = dbService.getDb();
        (db.exams || []).filter(e => e.user_id === currentUserId).forEach(exam => {
          if (exam.course) contextTerms.push(exam.course);
        });
        (db.reminders || []).filter(r => r.user_id === currentUserId).forEach(r => {
          if (r.title) contextTerms.push(r.title);
        });
        (db.events || []).filter(ev => ev.user_id === currentUserId).forEach(ev => {
          if (ev.title) contextTerms.push(ev.title);
        });
      } catch (e) {
        console.warn('Could not collect context terms for STT:', e);
      }

      const transcript = await transcribeAudioWithGemini(audioBase64, mimeType || 'audio/webm', profileName, contextTerms);
      res.json({ transcript, source: 'gemini-stt' });
    } catch (err: any) {
      console.error("STT endpoint error:", err);
      res.status(500).json({ error: err.message || "STT failed" });
    }
  });

  // ==================== GEMINI 3.8 NEURAL TTS & VOICE API ====================
  app.post("/api/tts/speak", async (req, res) => {
    const { text, voiceName, style } = req.body || {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for TTS" });
    }

    try {
      const profile = currentUserId ? dbService.getProfile(currentUserId) : null;
      const preferredVoice = voiceName || (profile as any)?.voice_gender || "Aoede";
      const result = await synthesizeSpeechWithGemini(text, { voiceName: preferredVoice, style });
      res.json(result);
    } catch (err: any) {
      console.warn("[TTS_SPEAK_FALLBACK]", err?.message);
      res.status(503).json({
        error: err?.message || "Neural TTS unavailable",
        spokenText: formatTextForNaturalSpeech(text)
      });
    }
  });

  app.post("/api/tts/stream", async (req, res) => {
    const { text, voiceName, style } = req.body || {};
    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for streaming TTS" });
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();

    try {
      const profile = currentUserId ? dbService.getProfile(currentUserId) : null;
      const preferredVoice = voiceName || (profile as any)?.voice_gender || "Aoede";
      const result = await streamSpeechWithGemini(
        text,
        (pcmBase64) => {
          res.write(`data: ${JSON.stringify({ type: "audio", pcmBase64, sampleRate: 24000 })}\n\n`);
        },
        { voiceName: preferredVoice, style }
      );
      res.write(`data: ${JSON.stringify({ type: "done", ...result })}\n\n`);
      res.end();
    } catch (err: any) {
      res.write(`data: ${JSON.stringify({ type: "error", error: err?.message || "TTS stream failed" })}\n\n`);
      res.end();
    }
  });

  // ==================== AUTHENTICATION API ====================
  app.get("/api/auth/session", (req, res) => {
    const user = dbService.getUserById(currentUserId);
    if (!user) {
      return res.json({ session: null });
    }
    const profile = dbService.getProfile(user.id);
    res.json({ session: { user, profile } });
  });

  app.post("/api/auth/login", (req, res) => {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: "Email is required" });
    }
    // Simple sign in / auto sign up
    let user = dbService.getUserByEmail(email);
    if (!user) {
      user = dbService.createUser(email, "Guest User");
    }
    currentUserId = user.id;
    const profile = dbService.getProfile(user.id);
    res.json({ user, profile });
  });

  app.post("/api/auth/logout", (req, res) => {
    currentUserId = "";
    res.json({ success: true });
  });

  // ==================== PROFILE API ====================
  app.get("/api/profile", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const profile = dbService.getProfile(currentUserId);
    res.json(profile || { error: "Profile not found" });
  });

  app.put("/api/profile", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const updated = dbService.updateProfile(currentUserId, req.body);
    res.json(updated);
  });

  // ==================== REMINDERS API ====================
  app.get("/api/reminders", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.list(req, res, currentUserId);
  });

  app.post("/api/reminders", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.create(req, res, currentUserId);
  });

  app.put("/api/reminders/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.update(req, res, currentUserId);
  });

  app.put("/api/reminders/:id/trigger", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.trigger(req, res, currentUserId);
  });

  app.put("/api/reminders/:id/complete", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.complete(req, res, currentUserId);
  });

  app.put("/api/reminders/:id/cancel", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.cancelState(req, res, currentUserId);
  });

  app.delete("/api/reminders/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    reminderController.delete(req, res, currentUserId);
  });

  app.post("/api/reminders/reformulate", async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { title, description } = req.body;
    try {
      const profile = dbService.getProfile(currentUserId);
      const userName = profile?.full_name ? profile.full_name.trim().split(' ')[0] : undefined;
      const speechText = await reformulateReminder(title, description, userName);
      res.json({ speechText });
    } catch (err) {
      console.error("Reformulation API error:", err);
      res.status(500).json({ error: "Failed to reformulate reminder text" });
    }
  });

  // ==================== TASKS & PLANNING API ====================
  app.get("/api/tasks", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.listTasks(req, res, currentUserId);
  });

  app.post("/api/tasks", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.createTask(req, res, currentUserId);
  });

  app.put("/api/tasks/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.updateTask(req, res, currentUserId);
  });

  app.delete("/api/tasks/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.deleteTask(req, res, currentUserId);
  });

  app.get("/api/plans", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.listPlans(req, res, currentUserId);
  });

  app.post("/api/plans", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.createPlan(req, res, currentUserId);
  });

  app.put("/api/plans/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.updatePlan(req, res, currentUserId);
  });

  app.post("/api/plans/generate", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    planningController.generatePlan(req, res, currentUserId);
  });

  // ==================== STUDY TRACKING API ====================
  app.get("/api/study-tracking", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const data = dbService.getStudyTracking(currentUserId);
    res.json(data);
  });

  app.put("/api/study-tracking", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const updated = dbService.saveStudyTracking(currentUserId, req.body);
    res.json(updated);
  });

  app.post("/api/study-tracking/generate", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const updated = dbService.saveStudyTracking(currentUserId, req.body || {});
    res.json(updated);
  });

  // Legacy Exams compatibility routes
  app.get("/api/exams", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.listExams(req, res, currentUserId);
  });

  app.post("/api/exams", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.createExam(req, res, currentUserId);
  });

  app.put("/api/exams/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.updateExam(req, res, currentUserId);
  });

  app.delete("/api/exams/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.deleteExam(req, res, currentUserId);
  });

  app.get("/api/study-sessions", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.listSessions(req, res, currentUserId);
  });

  app.post("/api/study-sessions/generate", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.generateSessions(req, res, currentUserId);
  });

  app.put("/api/study-sessions/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    studyController.updateSession(req, res, currentUserId);
  });

  // ==================== EVENTS API ====================
  app.get("/api/events", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    eventController.list(req, res, currentUserId);
  });

  app.post("/api/events", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    eventController.create(req, res, currentUserId);
  });

  app.put("/api/events/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    eventController.update(req, res, currentUserId);
  });

  app.delete("/api/events/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    eventController.delete(req, res, currentUserId);
  });

  // ==================== MEMORY VAULT API ====================
  app.get("/api/memory-vault", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    res.json(dbService.getMemoryVaultItems(currentUserId));
  });

  app.post("/api/memory-vault", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { title, content, category, tags } = req.body;
    const newItem = dbService.createMemoryVaultItem(currentUserId, {
      title: title || 'Saved Vault Note',
      content: content || title || '',
      category: category || 'General',
      tags: tags || []
    });

    dbService.createNotificationHistory(currentUserId, {
      type: 'MEMORY_VAULT',
      title: `Saved Vault Note: "${newItem.title}"`,
      description: `Information saved in Memory Vault: ${newItem.content.slice(0, 60)}...`,
      source_id: newItem.id,
      status: 'completed',
      metadata: { category: newItem.category }
    });

    res.status(201).json(newItem);
  });

  app.put("/api/memory-vault/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const updated = dbService.updateMemoryVaultItem(currentUserId, req.params.id, req.body);
    res.json(updated);
  });

  app.delete("/api/memory-vault/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const deleted = dbService.deleteMemoryVaultItem(currentUserId, req.params.id);
    res.json({ success: deleted });
  });

  // Convert Memory Vault Note to Reminder, Event, Planning Task, or Study Exam
  app.post("/api/memory-vault/:id/convert", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { targetModule, date, time, priority } = req.body;
    const vaultItems = dbService.getMemoryVaultItems(currentUserId);
    const item = vaultItems.find(v => v.id === req.params.id);

    if (!item) {
      return res.status(404).json({ error: "Memory Vault item not found" });
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const defaultTime = time || '09:00';
    const defaultDate = date || todayStr;

    let convertedResult: any = null;

    if (targetModule === 'REMINDER' || targetModule === 'reminders') {
      convertedResult = dbService.createReminder(currentUserId, {
        title: item.title,
        description: item.content,
        date: defaultDate,
        time: defaultTime,
        repeat: 'none',
        priority: priority || 'medium',
        voice_notification: true,
        active: true,
        category: 'Vault Converted'
      });
    } else if (targetModule === 'EVENT' || targetModule === 'events') {
      convertedResult = dbService.createEvent(currentUserId, {
        title: item.title,
        description: item.content,
        date: defaultDate,
        time: defaultTime,
        location: item.category === 'Location' ? item.content : 'TBD',
        reminder_time: '30 minutes before',
        participants: []
      });
    } else if (targetModule === 'PLANNING' || targetModule === 'planning') {
      convertedResult = dbService.createTask(currentUserId, {
        title: item.title,
        date: defaultDate,
        time: defaultTime,
        duration_hours: 1,
        priority: priority || 'medium',
        status: 'pending'
      });
    } else if (targetModule === 'STUDY_TRACKING' || targetModule === 'study') {
      convertedResult = dbService.createExam(currentUserId, {
        course: item.title,
        exam_date: defaultDate,
        difficulty: 'medium',
        study_hours_per_day: 2,
        preferred_study_time: '18:00 - 20:00',
        available_days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        remaining_chapters: 5,
        progress: 0,
        auto_reminders: true
      });
    }

    dbService.createNotificationHistory(currentUserId, {
      type: 'MEMORY_VAULT',
      title: `Converted Vault Note to ${targetModule}`,
      description: `"${item.title}" converted into ${targetModule}.`,
      status: 'completed'
    });

    res.json({ success: true, targetModule, item: convertedResult });
  });

  // ==================== MEMORIES API ====================
  app.get("/api/memories", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    res.json(dbService.getMemories(currentUserId));
  });

  app.post("/api/memories", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { text, category } = req.body;
    const newMemory = dbService.createMemory(currentUserId, {
      text,
      category: category || 'Preference'
    });
    res.status(201).json(newMemory);
  });

  app.put("/api/memories/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const updated = dbService.updateMemory(currentUserId, req.params.id, req.body);
    res.json(updated);
  });

  app.delete("/api/memories/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const deleted = dbService.deleteMemory(currentUserId, req.params.id);
    res.json({ success: deleted });
  });

  // ==================== NOTIFICATIONS API ====================
  app.get("/api/notifications", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    notificationController.list(req, res, currentUserId);
  });

  app.post("/api/notifications/read", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    notificationController.markRead(req, res, currentUserId);
  });

  // ==================== NOTIFICATION HISTORY / ACTIVITIES API ====================
  app.get("/api/notification-history", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    notificationController.listHistory(req, res, currentUserId);
  });

  app.post("/api/notification-history", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    notificationController.createHistory(req, res, currentUserId);
  });

  app.delete("/api/notification-history", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const db = dbService.getDb();
    db.notification_history = (db.notification_history || []).filter((item: any) => item.user_id !== currentUserId);
    dbService.writeDb(db);
    res.json({ success: true });
  });

  app.delete("/api/notification-history/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    notificationController.deleteHistory(req, res, currentUserId);
  });

  // ==================== SMART ACTIONS API ====================
  app.get("/api/smart-actions", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    actionController.list(req, res, currentUserId);
  });

  app.post("/api/smart-actions", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    actionController.create(req, res, currentUserId);
  });

  app.put("/api/smart-actions/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    actionController.update(req, res, currentUserId);
  });

  app.delete("/api/smart-actions/:id", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    actionController.delete(req, res, currentUserId);
  });

  app.post("/api/smart-actions/:id/execute", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    actionController.execute(req, res, currentUserId);
  });

  // ==================== XENA AUTHORITATIVE IDENTITY & CAPABILITIES API ====================
  app.get("/api/identity", (req, res) => {
    res.json({
      identity: XENA_OFFICIAL_IDENTITY,
      capabilities: XENA_CAPABILITY_REGISTRY
    });
  });

  // ==================== INTELLIGENT AI CHAT & ASSISTANT ACTION ENGINE ====================
  app.get("/api/chat/messages", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const conversation = dbService.getOrCreateConversation(currentUserId);
    res.json(dbService.getMessages(conversation.id));
  });

  app.post("/api/chat/clear", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const conversation = dbService.getOrCreateConversation(currentUserId);
    dbService.clearMessages(conversation.id);
    // The cleared transcript's pending question and rolling summary describe nothing any more.
    getOrchestrator().resetConversation(currentUserId, conversation.id, { dropSummary: true });
    ServerActionEngine.clearPendingDraft(currentUserId);
    res.json({ success: true });
  });

  app.post("/api/chat/new", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const newConv = dbService.createNewConversation(currentUserId);
    ServerActionEngine.clearPendingDraft(currentUserId);
    // A new conversation starts with no pending question carried over from the previous one.
    conversationStateStore.clearPendingForUser(currentUserId);
    res.json({ conversation: newConv, success: true });
  });

  // ==================== SCHEDULED NOTIFICATION INBOX ====================
  // Notifications delivered by the notification worker that this client has not shown yet
  // (advance reminder notices, event notices, reminders that fired while the app was closed).
  app.get("/api/notifications/pending", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    res.json(notificationScheduler.listUnacknowledged(currentUserId).map(n => ({
      id: n.id,
      title: n.title,
      body: n.body,
      source_type: n.source_type,
      source_id: n.source_id,
      offset_minutes: n.offset_minutes,
      fire_at: n.fire_at
    })));
  });

  app.post("/api/notifications/ack", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.slice(0, 100) : [];
    res.json({ acknowledged: notificationScheduler.acknowledge(currentUserId, ids) });
  });

  // Notification schedule of one reminder or event (owner only).
  app.get("/api/notifications/schedule/:sourceType/:sourceId", (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const sourceType = req.params.sourceType === "event" ? "event" : "reminder";
    res.json(notificationScheduler.listForSource(currentUserId, sourceType, req.params.sourceId).map(n => ({
      id: n.id, offset_minutes: n.offset_minutes, fire_at: n.fire_at, status: n.status, attempts: n.attempts
    })));
  });

  // ==================== ORCHESTRATION DEBUG & OBSERVABILITY ====================
  // Disabled unless XENA_DEBUG_TOKEN is set; callers must present it in x-xena-debug-token.
  // Responses carry operational metadata only (no message text, no Vault content, no keys).
  const requireDebugToken = (req: express.Request, res: express.Response): boolean => {
    const expected = getAIConfig().debugToken;
    if (!expected) {
      res.status(404).json({ error: `API route ${req.method} ${req.originalUrl} not found` });
      return false;
    }
    if (req.get("x-xena-debug-token") !== expected) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    return true;
  };

  app.get("/api/debug/orchestrator", (req, res) => {
    if (!requireDebugToken(req, res)) return;
    res.json({ enabled: orchestratorEnabled(), ...getOrchestrator().describe() });
  });

  app.get("/api/debug/traces", (req, res) => {
    if (!requireDebugToken(req, res)) return;
    const limit = Math.min(200, Math.max(1, Number.parseInt(String(req.query.limit || "30"), 10) || 30));
    res.json({
      turns: recentLogs("agent_execution_logs", limit),
      model_calls: recentLogs("model_usage_logs", limit * 3)
    });
  });

  app.get("/api/debug/metrics", (req, res) => {
    if (!requireDebugToken(req, res)) return;
    res.json(buildMetricsSnapshot());
  });

  app.get("/api/debug/models", async (req, res) => {
    if (!requireDebugToken(req, res)) return;
    res.json(await verifyConfiguredModels(false));
  });

  app.post(["/api/chat", "/api/chat/message"], async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { text, type } = req.body;
    if (!text) return res.status(400).json({ error: "Message text is required" });
    if (rateLimited(req)) return res.status(429).json({ error: "Too many messages in a short time. Please wait a moment." });

    // ---- Xena Intelligent Orchestration Engine ----
    if (orchestratorEnabled()) {
      const turn = await getOrchestrator().handleTurn({
        userId: currentUserId,
        text: String(text),
        channel: type === "voice" ? "voice" : "chat",
        messageType: type || "text",
        ...turnHints(req.body)
      });
      return res.json({
        userMessage: turn.userMessage,
        assistantMessage: turn.assistantMessage,
        intent: turn.legacyIntent,
        actionResults: turn.legacyActionResults,
        requestId: turn.requestId
      });
    }

    // Post-transcription contextual normalization
    const normalized = normalizeUserInput(text);
    const cleanedText = normalized.finalTranscript;

    const conversation = dbService.getOrCreateConversation(currentUserId);

    console.log('[CHAT_INPUT]', { rawText: text, cleanedText, wasCorrected: normalized.wasCorrected });

    // 1. Save user's message in local DB
    const recentHistory = dbService.getMessages(conversation.id).slice(-6);
    const userMsg = dbService.createMessage(conversation.id, {
      sender: 'user',
      text: cleanedText,
      type: type || 'text'
    });

    // 1.1 Dedicated Authoritative Identity, Purpose & Capability Path FIRST (NEVER intercepted by greeting shortcut or tools)
    const identityCheck = classifyIdentityOrCapability(cleanedText, recentHistory);
    if (identityCheck.isMatch) {
      console.log(`[ROUTING_DECISION] Category: IDENTITY_CAPABILITY | Type: ${identityCheck.category} | Query: "${cleanedText}" | Route: DIRECT_IDENTITY_PIPELINE | Action: NONE`);
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateAuthoritativeIdentityResponse(cleanedText, profile?.full_name, {
        mode: type === 'voice' ? 'voice' : 'chat',
        recentHistory
      });
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: type || 'text'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: 'IDENTITY_CAPABILITIES', category: identityCheck.category, featureId: identityCheck.featureId },
        actionResults: []
      });
    }

    // 1.2 Fast conversational path (pure greetings, well-being, gratitude)
    if (isSimpleGreeting(cleanedText)) {
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateConversationalResponse(cleanedText, profile?.full_name);
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: type || 'text'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: 'NORMAL_CHAT' },
        actionResults: []
      });
    }

    // 1.5 Check Pending Action Draft resolution first
    const pendingResult = await ServerActionEngine.resolvePendingDraft(currentUserId, cleanedText);
    if (pendingResult) {
      const assistantReply = pendingResult.summary;
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: 'text'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: pendingResult.intent },
        actionResults: [pendingResult]
      });
    }

    // 2. Proactive AI Intent Router with Follow-Up Protection
    const reminders = dbService.getReminders(currentUserId);
    const lastReminder = reminders.length > 0 ? reminders[reminders.length - 1] : null;
    const followUp = parseFollowUpUpdate(cleanedText, lastReminder);

    let intentClassification: any = null;
    let actionsToRun: any[] = [];

    if (followUp && followUp.isFollowUp && lastReminder && !/^(remind|create|set|add|schedule)/i.test(cleanedText.toLowerCase())) {
      console.log(`[Xena Follow-Up] Directing update to existing reminder ID ${lastReminder.id}:`, followUp.updates);
      actionsToRun = [{
        intent: 'REMINDER',
        action: 'UPDATE',
        payload: { ...followUp.updates, id: lastReminder.id }
      }];
      intentClassification = {
        intent: 'REMINDER',
        intents: ['REMINDER'],
        actions: actionsToRun,
        explanation: `Updating existing reminder "${lastReminder.title}" (${lastReminder.id})`
      };
    } else {
      const recentMsgs = dbService.getMessages(conversation.id).slice(-6);
      intentClassification = await routeUserIntent(cleanedText, recentMsgs);
      console.log('[AI_INTENT]', { intent: intentClassification.intent, classification: intentClassification });

      if (intentClassification.intent === 'AMBIGUOUS') {
        const assistantMsg = dbService.createMessage(conversation.id, {
          sender: 'assistant',
          text: intentClassification.clarificationPrompt || "What would you like me to do with that information?",
          type: 'text'
        });
        return res.json({
          userMessage: userMsg,
          assistantMessage: assistantMsg,
          intent: intentClassification,
          actionResults: []
        });
      }

      if (intentClassification.actions && intentClassification.actions.length > 0) {
        actionsToRun = intentClassification.actions;
      } else if (intentClassification.intent && intentClassification.intent !== 'NORMAL_CHAT') {
        actionsToRun = [{
          intent: intentClassification.intent,
          action: 'CREATE',
          payload: intentClassification.extractedData || {}
        }];
      }
    }

    console.log('[ACTION_DISPATCH]', { actions: actionsToRun });

    const actionResults = await ServerActionEngine.executeActions(currentUserId, actionsToRun, cleanedText);

    // 4. Proactive AI Memory Check
    const memorizedText = await checkAndMemorize(currentUserId, cleanedText);

    // 5. Generate AI response contextually grounded
    let assistantReply = await chatWithNexa(currentUserId, conversation.id, cleanedText, actionResults);
    if (!assistantReply || !assistantReply.trim()) {
      assistantReply = "Done — Action completed. Would you like to add anything else?";
    }

    console.log('[CHAT_RESPONSE]', { response: assistantReply });

    // 6. Save AI's response in DB only if non-empty
    const assistantMsg = dbService.createMessage(conversation.id, {
      sender: 'assistant',
      text: assistantReply.trim(),
      type: 'text'
    });

    res.json({
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      intent: intentClassification,
      actionResults,
      memorized: memorizedText
    });
  });

  // ==================== FAST LIVE CONVERSATIONAL MODE ENDPOINT ====================
  app.post("/api/chat/live", async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const startTime = Date.now();
    const { text, type } = req.body;

    if (!text || typeof text !== 'string') {
      return res.status(400).json({ error: "Message text is required" });
    }

    const normalized = normalizeUserInput(text);
    const cleanedText = normalized.finalTranscript;

    if (!cleanedText) {
      return res.status(400).json({ error: "Empty input message" });
    }
    if (rateLimited(req)) return res.status(429).json({ error: "Too many messages in a short time. Please wait a moment." });

    // ---- Xena Intelligent Orchestration Engine (voice channel) ----
    if (orchestratorEnabled()) {
      const turn = await getOrchestrator().handleTurn({
        userId: currentUserId,
        text,
        channel: "voice",
        messageType: type || "voice",
        ...turnHints(req.body)
      });
      return res.json({
        userMessage: turn.userMessage,
        assistantMessage: turn.assistantMessage,
        intent: turn.legacyIntent,
        actionResults: turn.legacyActionResults,
        replyText: turn.replyText,
        spokenReplyText: formatTextForNaturalSpeech(turn.replyText),
        requestId: turn.requestId,
        timings: { totalMs: Date.now() - startTime, aiMs: Date.now() - startTime }
      });
    }

    const conversation = dbService.getOrCreateConversation(currentUserId);

    // Save user's message in local DB
    const recentLiveHistory = dbService.getMessages(conversation.id).slice(-6);
    const userMsg = dbService.createMessage(conversation.id, {
      sender: 'user',
      text: cleanedText,
      type: type || 'voice'
    });

    // Dedicated Authoritative Identity & Capability Inquiry Path FIRST for Live Mode (spoken-friendly 1-2 sentences)
    const identityCheck = classifyIdentityOrCapability(cleanedText, recentLiveHistory);
    if (identityCheck.isMatch) {
      console.log(`[ROUTING_DECISION_LIVE] Category: IDENTITY_CAPABILITY | Type: ${identityCheck.category} | Query: "${cleanedText}" | Route: LIVE_IDENTITY_PIPELINE`);
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateAuthoritativeIdentityResponse(cleanedText, profile?.full_name, {
        mode: 'voice',
        recentHistory: recentLiveHistory
      });
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: 'voice'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: 'IDENTITY_CAPABILITIES', category: identityCheck.category, featureId: identityCheck.featureId },
        actionResults: [],
        replyText: assistantReply,
        spokenReplyText: formatTextForNaturalSpeech(assistantReply),
        timings: {
          totalMs: Date.now() - startTime,
          aiMs: 0
        }
      });
    }

    // Fast conversational path (pure greetings, well-being, gratitude)
    if (isSimpleGreeting(cleanedText)) {
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateConversationalResponse(cleanedText, profile?.full_name);
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: 'voice'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: 'NORMAL_CHAT' },
        actionResults: [],
        replyText: assistantReply,
        spokenReplyText: formatTextForNaturalSpeech(assistantReply),
        timings: {
          totalMs: Date.now() - startTime,
          aiMs: 0
        }
      });
    }

    // Check Pending Action Draft resolution first
    const pendingResult = await ServerActionEngine.resolvePendingDraft(currentUserId, cleanedText);
    if (pendingResult) {
      let assistantReply = pendingResult.summary;
      if (pendingResult.targetModule === 'Reminder' && pendingResult.data?.title && pendingResult.data?.date && pendingResult.data?.time && !pendingResult.data?.pending) {
        const todayStr = new Date().toISOString().split('T')[0];
        const dateWord = pendingResult.data.date === todayStr ? 'today' : `on ${pendingResult.data.date}`;
        assistantReply = `Done. I'll remind you ${dateWord} at ${pendingResult.data.time} to ${pendingResult.data.title}.`;
      }
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: 'text'
      });
      return res.json({
        userMessage: userMsg,
        assistantMessage: assistantMsg,
        intent: { intent: pendingResult.intent },
        actionResults: [pendingResult],
        replyText: assistantReply,
        spokenReplyText: formatTextForNaturalSpeech(assistantReply),
        latency: {
          totalMs: Date.now() - startTime,
          sttMs: 0,
          aiMs: Date.now() - startTime
        }
      });
    }

    // 1. Proactive AI Intent Router with Follow-Up Protection
    const reminders = dbService.getReminders(currentUserId);
    const lastReminder = reminders.length > 0 ? reminders[reminders.length - 1] : null;
    const followUp = parseFollowUpUpdate(cleanedText, lastReminder);

    let intentClassification: any = null;
    let actionsToRun: any[] = [];

    if (followUp && followUp.isFollowUp && lastReminder) {
      actionsToRun = [{
        intent: 'REMINDER',
        action: 'UPDATE',
        payload: { ...followUp.updates, id: lastReminder.id }
      }];
      intentClassification = {
        intent: 'REMINDER',
        intents: ['REMINDER'],
        actions: actionsToRun,
        explanation: `Updating existing reminder "${lastReminder.title}" (${lastReminder.id})`
      };
    } else {
      intentClassification = await routeUserIntent(cleanedText);

      if (intentClassification.actions && intentClassification.actions.length > 0) {
        actionsToRun = intentClassification.actions;
      } else if (intentClassification.intent && intentClassification.intent !== 'NORMAL_CHAT') {
        actionsToRun = [{
          intent: intentClassification.intent,
          action: 'CREATE',
          payload: intentClassification.extractedData || {}
        }];
      }
    }

    // Execute actions instantly in DB
    const actionResults = await ServerActionEngine.executeActions(currentUserId, actionsToRun, cleanedText);

    // NON-BLOCKING Background Memory Extraction
    checkAndMemorize(currentUserId, cleanedText).catch(err => {
      console.warn("[Background Memory Extraction Warning]", err);
    });

    // Generate fast voice response (1-3 sentences max)
    const aiStartTime = Date.now();
    let assistantReply = await chatWithXenaLive(currentUserId, conversation.id, cleanedText, actionResults);
    const aiEndTime = Date.now();

    if (!assistantReply || !assistantReply.trim()) {
      assistantReply = "Done — Action completed.";
    }

    // Save AI response in DB
    const assistantMsg = dbService.createMessage(conversation.id, {
      sender: 'assistant',
      text: assistantReply.trim(),
      type: 'voice'
    });

    const totalDurationMs = Date.now() - startTime;

    res.json({
      userMessage: userMsg,
      assistantMessage: assistantMsg,
      intent: intentClassification,
      actionResults,
      replyText: assistantReply.trim(),
      spokenReplyText: formatTextForNaturalSpeech(assistantReply.trim()),
      timings: {
        totalMs: totalDurationMs,
        aiMs: aiEndTime - aiStartTime
      }
    });
  });

  // ==================== GEMINI LIVE PRE-WARM ENDPOINT ====================
  app.post("/api/chat/live/prewarm", (req, res) => {
    const { voiceName } = req.body || {};
    try {
      prewarmGeminiLiveSessions(voiceName);
    } catch {}
    res.json({ ok: true });
  });

  // ==================== GEMINI LIVE REAL-TIME AUDIO + ACTION STREAM ENDPOINT ====================
  app.post("/api/chat/live/stream", async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const reqStartMs = Date.now();
    const { text, voiceName, turnId } = req.body || {};

    if (!text || typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Message text is required" });
    }

    const normalized = normalizeUserInput(text);
    const cleanedText = normalized.finalTranscript;

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (res.flushHeaders) res.flushHeaders();
    res.write(": ping\n\n");

    const streamAbortController = new AbortController();
    let clientDisconnected = false;
    req.on("close", () => {
      clientDisconnected = true;
      streamAbortController.abort();
    });

    const safeWriteSse = (payload: any) => {
      if (!clientDisconnected && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    // ---- Xena Intelligent Orchestration Engine (live voice) ----
    // The orchestrator decides and executes; this route only turns the outcome into audio.
    if (orchestratorEnabled()) {
      try {
        let firstAudioMs: number | undefined;
        const onAudio = (pcmBase64: string) => {
          if (firstAudioMs === undefined) firstAudioMs = Date.now() - reqStartMs;
          safeWriteSse({ type: "audio", turnId, pcmBase64, sampleRate: 24000 });
        };

        const decideStartMs = Date.now();
        const turn = await getOrchestrator().handleTurn({
          userId: currentUserId,
          text,
          channel: "voice",
          messageType: "voice",
          generateReply: false,
          ...turnHints(req.body)
        });
        const decideMs = Date.now() - decideStartMs;

        if (turn.legacyActionResults.length > 0) {
          safeWriteSse({ type: "actions", turnId, actionResults: turn.legacyActionResults });
        }

        let replyText = turn.replyText;
        let spokenReply = "";
        let assistantMsg: any = null;

        if (replyText) {
          // A verified outcome (action result, clarification, identity answer): persist it
          // even if the student interrupts the audio, so the transcript reflects what was done.
          assistantMsg = dbService.createMessage(turn.conversationId, { sender: "assistant", text: replyText, type: "voice" });
          spokenReply = formatTextForNaturalSpeech(replyText);
          safeWriteSse({ type: "transcript", turnId, delta: spokenReply, fullText: replyText, actionResults: turn.legacyActionResults });
          if (!clientDisconnected) {
            await streamSpeechWithGemini(spokenReply, onAudio, { voiceName, signal: streamAbortController.signal });
          }
        } else if (!clientDisconnected) {
          // Open conversation: native Gemini Live audio turn (existing voice pipeline, unchanged).
          let accumulated = "";
          const finalReply = await streamGeminiLiveTurn(currentUserId, turn.conversationId, cleanedText, [], voiceName, {
            onTranscriptDelta: (delta) => {
              accumulated += delta;
              safeWriteSse({ type: "transcript", turnId, delta });
            },
            onAudioChunk: onAudio,
            signal: streamAbortController.signal
          });
          if (!clientDisconnected) {
            replyText = (finalReply || accumulated || "I'm here and listening.").trim();
            spokenReply = formatTextForNaturalSpeech(replyText);
            assistantMsg = dbService.createMessage(turn.conversationId, { sender: "assistant", text: replyText, type: "voice" });
          }
        }

        if (!clientDisconnected && replyText) {
          safeWriteSse({
            type: "done",
            turnId,
            replyText,
            spokenReplyText: spokenReply,
            assistantMessage: assistantMsg,
            actionResults: turn.legacyActionResults,
            serverMetrics: {
              intentMs: decideMs,
              actionMs: 0,
              firstAudioMs,
              totalMs: Date.now() - reqStartMs,
              routeType: String(turn.legacyIntent.intent)
            }
          });
        }
        if (!res.writableEnded) res.end();
      } catch (err: any) {
        if (!clientDisconnected) {
          console.error("[LIVE_STREAM_ERROR]", err);
          safeWriteSse({ type: "error", turnId, error: err?.message || "Live stream error" });
        }
        if (!res.writableEnded) res.end();
      }
      return;
    }

    const conversation = dbService.getOrCreateConversation(currentUserId);
    const recentLiveStreamHistory = dbService.getMessages(conversation.id).slice(-6);
    dbService.createMessage(conversation.id, {
      sender: "user",
      text: cleanedText,
      type: "voice"
    });

    try {
      let firstAudioMs: number | undefined;
      const isIdentityTurn = classifyIdentityOrCapability(cleanedText, recentLiveStreamHistory).isMatch;

      // 1. Check Pending Action Draft resolution first (unless user is asking an identity/capability question)
      const pendingResult = isIdentityTurn ? null : await ServerActionEngine.resolvePendingDraft(currentUserId, cleanedText);
      if (pendingResult) {
        let spokenReply = formatTextForNaturalSpeech(pendingResult.summary);
        if (pendingResult.targetModule === "Reminder" && pendingResult.data?.title && pendingResult.data?.date && pendingResult.data?.time && !pendingResult.data?.pending) {
          const todayStr = new Date().toISOString().split("T")[0];
          const dateWord = pendingResult.data.date === todayStr ? "today" : `on ${pendingResult.data.date}`;
          spokenReply = `All set! I'll remind you ${dateWord} at ${pendingResult.data.time} to ${pendingResult.data.title}.`;
        }

        const assistantMsg = dbService.createMessage(conversation.id, {
          sender: "assistant",
          text: pendingResult.summary,
          type: "voice"
        });

        safeWriteSse({ type: "transcript", turnId, delta: spokenReply, fullText: pendingResult.summary, actionResults: [pendingResult] });
        if (!clientDisconnected) {
          await streamSpeechWithGemini(
            spokenReply,
            (pcmBase64) => {
              if (firstAudioMs === undefined) firstAudioMs = Date.now() - reqStartMs;
              safeWriteSse({ type: "audio", turnId, pcmBase64, sampleRate: 24000 });
            },
            { voiceName, signal: streamAbortController.signal }
          );
        }
        safeWriteSse({
          type: "done",
          turnId,
          replyText: pendingResult.summary,
          spokenReplyText: spokenReply,
          assistantMessage: assistantMsg,
          actionResults: [pendingResult],
          serverMetrics: {
            intentMs: 0,
            actionMs: 0,
            firstAudioMs,
            totalMs: Date.now() - reqStartMs,
            routeType: "pending_draft"
          }
        });
        if (!res.writableEnded) res.end();
        return;
      }

      // 2. Execute Intent Routing & Database Actions
      const intentStartMs = Date.now();
      const reminders = dbService.getReminders(currentUserId);
      const lastReminder = reminders.length > 0 ? reminders[reminders.length - 1] : null;
      const followUp = isIdentityTurn ? null : parseFollowUpUpdate(cleanedText, lastReminder);

      let actionsToRun: any[] = [];
      let routeType = isIdentityTurn ? "identity_capabilities" : "fast_chat";
      if (followUp && followUp.isFollowUp && lastReminder) {
        actionsToRun = [{
          intent: "REMINDER",
          action: "UPDATE",
          payload: { ...followUp.updates, id: lastReminder.id }
        }];
        routeType = "followup_update";
      } else if (!isSimpleGreeting(cleanedText) && !isIdentityTurn) {
        const intentClassification = await routeUserIntent(cleanedText);
        routeType = intentClassification.intent || "NORMAL_CHAT";
        if (intentClassification.actions && intentClassification.actions.length > 0) {
          actionsToRun = intentClassification.actions;
        } else if (intentClassification.intent && intentClassification.intent !== "NORMAL_CHAT") {
          actionsToRun = [{
            intent: intentClassification.intent,
            action: "CREATE",
            payload: intentClassification.extractedData || {}
          }];
        }
      }
      const intentMs = Date.now() - intentStartMs;

      const actionStartMs = Date.now();
      const actionResults = actionsToRun.length > 0
        ? await ServerActionEngine.executeActions(currentUserId, actionsToRun, cleanedText)
        : [];
      const actionMs = Date.now() - actionStartMs;

      if (actionResults.length > 0) {
        safeWriteSse({ type: "actions", turnId, actionResults });
      }

      if (clientDisconnected) {
        if (!res.writableEnded) res.end();
        return;
      }

      // 3. Stream Gemini Live Native Audio + Synchronized Transcript
      let accumulatedTranscript = "";
      const finalReply = await streamGeminiLiveTurn(
        currentUserId,
        conversation.id,
        cleanedText,
        actionResults,
        voiceName,
        {
          onTranscriptDelta: (delta) => {
            accumulatedTranscript += delta;
            safeWriteSse({ type: "transcript", turnId, delta });
          },
          onAudioChunk: (pcmBase64) => {
            if (firstAudioMs === undefined) firstAudioMs = Date.now() - reqStartMs;
            safeWriteSse({ type: "audio", turnId, pcmBase64, sampleRate: 24000 });
          },
          signal: streamAbortController.signal
        }
      );

      if (!clientDisconnected) {
        const savedText = (finalReply || accumulatedTranscript || "I'm here and listening.").trim();
        if (savedText) {
          const assistantMsg = dbService.createMessage(conversation.id, {
            sender: "assistant",
            text: savedText,
            type: "voice"
          });
          safeWriteSse({
            type: "done",
            turnId,
            replyText: savedText,
            spokenReplyText: formatTextForNaturalSpeech(savedText),
            assistantMessage: assistantMsg,
            actionResults,
            serverMetrics: {
              intentMs,
              actionMs,
              firstAudioMs,
              totalMs: Date.now() - reqStartMs,
              routeType
            }
          });
        }
      }
      if (!res.writableEnded) res.end();

      // Deferred non-blocking memory check AFTER response stream completes so it never adds turn latency
      if (/\b(remember|vault|save|keep|store|mother|father|sister|brother|prefer|favorite|goal)\b/i.test(cleanedText)) {
        setImmediate(() => {
          checkAndMemorize(currentUserId, cleanedText).catch(() => {});
        });
      }
    } catch (err: any) {
      if (!clientDisconnected) {
        console.error("[LIVE_STREAM_ERROR]", err);
        safeWriteSse({ type: "error", turnId, error: err?.message || "Live stream error" });
      }
      if (!res.writableEnded) res.end();
    }
  });

  // Streaming SSE endpoint for real-time token streaming
  app.post("/api/chat/stream", async (req, res) => {
    if (!currentUserId) return res.status(401).json({ error: "Unauthorized" });
    const { text, type } = req.body;
    if (!text) return res.status(400).json({ error: "Message text is required" });

    // Post-transcription contextual normalization
    const normalized = normalizeUserInput(text);
    const cleanedText = normalized.finalTranscript;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (res.flushHeaders) {
      res.flushHeaders();
    }
    // Flush immediate keep-alive comment so proxies (e.g. Render, Vercel) establish connection without waiting for model processing
    res.write(': ping\n\n');

    // ---- Xena Intelligent Orchestration Engine (streaming chat) ----
    if (orchestratorEnabled()) {
      const writeSse = (payload: any) => {
        if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };
      try {
        if (rateLimited(req)) {
          writeSse({ chunk: "You're sending messages very quickly — give me a moment and try again." });
          writeSse({ done: true, fullText: "", actionResults: [] });
          return res.end();
        }
        let streamed = "";
        const turn: TurnResult = await getOrchestrator().handleTurn({
          userId: currentUserId,
          text: String(text),
          channel: type === "voice" ? "voice" : "chat",
          messageType: type || "text",
          onChunk: (chunk: string) => {
            streamed += chunk;
            writeSse({ chunk });
          },
          ...turnHints(req.body)
        });
        // A turn answered from an earlier execution (client retry) streams nothing itself.
        if (!streamed && turn.replyText) writeSse({ chunk: turn.replyText });
        // The reply is already persisted at this point: the client refetches messages on `done`.
        writeSse({
          done: true,
          fullText: turn.replyText,
          message: turn.assistantMessage,
          intent: turn.legacyIntent,
          actionResults: turn.legacyActionResults,
          requestId: turn.requestId
        });
      } catch (err: any) {
        console.error("[Xena Stream Error]", err);
        writeSse({ error: err?.message || "Stream error" });
      }
      return res.end();
    }

    const conversation = dbService.getOrCreateConversation(currentUserId);

    console.log('[CHAT_INPUT]', { rawText: text, cleanedText, wasCorrected: normalized.wasCorrected });

    const recentStreamHistory = dbService.getMessages(conversation.id).slice(-6);
    dbService.createMessage(conversation.id, {
      sender: 'user',
      text: cleanedText,
      type: type || 'text'
    });

    // 1. Dedicated Authoritative Identity & Capability Inquiry Path FIRST for Streaming Mode
    const identityCheck = classifyIdentityOrCapability(cleanedText, recentStreamHistory);
    if (identityCheck.isMatch) {
      console.log(`[ROUTING_DECISION_STREAM] Category: IDENTITY_CAPABILITY | Type: ${identityCheck.category} | Query: "${cleanedText}" | Route: STREAM_IDENTITY_PIPELINE`);
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateAuthoritativeIdentityResponse(cleanedText, profile?.full_name, {
        mode: type === 'voice' ? 'voice' : 'chat',
        recentHistory: recentStreamHistory
      });
      res.write(`data: ${JSON.stringify({ chunk: assistantReply })}\n\n`);
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: type || 'text'
      });
      res.write(`data: ${JSON.stringify({ done: true, message: assistantMsg, intent: { intent: 'IDENTITY_CAPABILITIES', category: identityCheck.category, featureId: identityCheck.featureId }, actionResults: [] })}\n\n`);
      res.end();
      return;
    }

    // 2. Fast conversational path for pure greetings in stream
    if (isSimpleGreeting(cleanedText)) {
      const profile = dbService.getProfile(currentUserId);
      const assistantReply = generateConversationalResponse(cleanedText, profile?.full_name);
      res.write(`data: ${JSON.stringify({ chunk: assistantReply })}\n\n`);
      const assistantMsg = dbService.createMessage(conversation.id, {
        sender: 'assistant',
        text: assistantReply,
        type: type || 'text'
      });
      res.write(`data: ${JSON.stringify({ done: true, message: assistantMsg, intent: { intent: 'NORMAL_CHAT' }, actionResults: [] })}\n\n`);
      res.end();
      return;
    }

    let actionResults: any[] = [];
    try {
      const reminders = dbService.getReminders(currentUserId);
      const lastReminder = reminders.length > 0 ? reminders[reminders.length - 1] : null;
      const followUp = parseFollowUpUpdate(cleanedText, lastReminder);

      const events = dbService.getEvents(currentUserId);
      const lastIncompleteEvent = events.slice().reverse().find(e => e.date === 'Not specified' || e.time === 'Not specified' || e.location === 'Not specified');
      
      const recentAssistantMsg = dbService.getMessages(conversation.id).slice().reverse().find(m => m.sender === 'assistant');
      const wasAskedForEventField = recentAssistantMsg && (
        recentAssistantMsg.text.includes('Where will it take place?') ||
        recentAssistantMsg.text.includes('What date should I set for this event?') ||
        recentAssistantMsg.text.includes('What time will this event start?')
      );
      const hasExplicitEventUpdate = /\b(update|change|modify|edit|move|reschedule|change\s+the\s+time|change\s+the\s+date|change\s+the\s+location|make\s+it\s+at)\b/i.test(cleanedText.toLowerCase());
      const shouldCheckEventFollowUp = wasAskedForEventField || hasExplicitEventUpdate;

      const eventFollowUp = shouldCheckEventFollowUp && lastIncompleteEvent ? parseEventFollowUpUpdate(cleanedText, lastIncompleteEvent) : null;

      let actionsToRun: any[] = [];

      if (followUp && followUp.isFollowUp && lastReminder) {
        console.log(`[Xena Stream Follow-Up] Updating reminder ID ${lastReminder.id}:`, followUp.updates);
        actionsToRun = [{
          intent: 'REMINDER',
          action: 'UPDATE',
          payload: { ...followUp.updates, id: lastReminder.id }
        }];
      } else if (eventFollowUp && eventFollowUp.isFollowUp && lastIncompleteEvent) {
        console.log(`[Xena Stream Event Follow-Up] Updating event ID ${lastIncompleteEvent.id}:`, eventFollowUp.updates);
        actionsToRun = [{
          intent: 'EVENT',
          action: 'UPDATE',
          payload: { ...eventFollowUp.updates, id: lastIncompleteEvent.id }
        }];
      } else {
        const intentClassification = await routeUserIntent(cleanedText);
        console.log('[AI_INTENT]', { intent: intentClassification.intent, classification: intentClassification });

        if (intentClassification.actions && intentClassification.actions.length > 0) {
          actionsToRun = intentClassification.actions;
        } else if (intentClassification.intent && intentClassification.intent !== 'NORMAL_CHAT') {
          actionsToRun = [{
            intent: intentClassification.intent,
            action: 'CREATE',
            payload: intentClassification.extractedData || {}
          }];
        }
      }

      console.log('[ACTION_DISPATCH]', { actions: actionsToRun });

      actionResults = await ServerActionEngine.executeActions(currentUserId, actionsToRun, cleanedText);
      await checkAndMemorize(currentUserId, cleanedText);
    } catch (e) {
      console.warn('[Xena Chat Stream] Intent execution error:', e);
    }

    let accumulatedText = '';

    try {
      await chatWithXenaStream(
        currentUserId, 
        conversation.id, 
        cleanedText, 
        (chunk: string) => {
          accumulatedText += chunk;
          res.write(`data: ${JSON.stringify({ chunk })}\n\n`);
        },
        actionResults
      );

      console.log('[CHAT_RESPONSE]', { response: accumulatedText });

      if (accumulatedText && accumulatedText.trim().length > 0) {
        dbService.createMessage(conversation.id, {
          sender: 'assistant',
          text: accumulatedText.trim(),
          type: 'text'
        });
      }

      res.write(`data: ${JSON.stringify({ done: true, fullText: accumulatedText, actionResults })}\n\n`);
      res.end();
    } catch (err: any) {
      console.error("[Xena Stream Error]", err);
      res.write(`data: ${JSON.stringify({ error: err.message || 'Stream error' })}\n\n`);
      res.end();
    }
  });

  // API Fallback 404 & Error Handler to prevent Vite SPA from returning HTML on missing/failing API routes
  app.use("/api/*", (req, res) => {
    res.status(404).json({ error: `API route ${req.method} ${req.originalUrl} not found` });
  });

  // Global Express Error Handler for API
  app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
    console.error('[EXPRESS_ERROR]', err);
    if (req.path.startsWith('/api')) {
      return res.status(500).json({ error: err.message || 'Internal Server Error' });
    }
    next(err);
  });

  // ==================== ASSET/VITE STATIC DELIVERY ====================
  if (process.env.NODE_ENV !== "production") {
    const frontendDir = fs.existsSync(path.join(process.cwd(), "frontend"))
      ? path.join(process.cwd(), "frontend")
      : path.resolve(process.cwd(), "..", "frontend");
    if (fs.existsSync(frontendDir)) {
      const vite = await createViteServer({
        root: frontendDir,
        configFile: path.join(frontendDir, "vite.config.ts"),
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    }
  } else {
    const candidatePaths = [
      path.join(process.cwd(), "frontend", "dist"),
      path.resolve(process.cwd(), "..", "frontend", "dist"),
      path.join(process.cwd(), "dist")
    ];
    const distPath = candidatePaths.find(p => fs.existsSync(p));

    if (distPath) {
      app.use(express.static(distPath));
      app.get("*", (req, res) => {
        res.sendFile(path.join(distPath, "index.html"));
      });
    } else {
      app.get("/", (req, res) => {
        res.json({ status: "online", message: "Nexa AI Backend Service is operational" });
      });
    }
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Xena AI full-stack backend running on port ${PORT}`);
    console.log(`[XENA] Orchestration engine: ${orchestratorEnabled() ? "ON" : "OFF (legacy chat pipeline)"}`);

    if ((process.env.XENA_NOTIFICATION_ENGINE || "").toLowerCase() === "legacy") {
      // Previous behaviour: in-process reminder loop, single notification per reminder.
      reminderScheduler.start();
    } else {
      // Persistent schedule: one row per (record, offset), reconciled from the records.
      attachNotificationScheduler();
      notificationWorker.start();
    }

    // Never assume a configured model identifier exists: check each one against what the
    // provider lists and report mismatches. Report-only at boot (an alias a provider serves
    // but does not list must not be disabled); a model that really is unknown fails its
    // first call with "model_not_found" and the router's circuit breaker then skips it.
    verifyConfiguredModels(false)
      .then(reports => {
        for (const report of reports) {
          if (!report.configured) {
            console.log(`[XENA_MODELS] ${report.provider}: no credentials configured — provider disabled.`);
          } else if (!report.reachable) {
            console.warn(`[XENA_MODELS] ${report.provider}: could not list models (${report.error}); identifiers left unverified.`);
          } else {
            for (const model of report.models) {
              if (model.served) console.log(`[XENA_MODELS] ${report.provider}:${model.model} verified.`);
              else console.warn(`[XENA_MODELS] ${report.provider}:${model.model} is NOT in the provider's model list — check this identifier (used for: ${model.tasks.join(", ")}). It will be skipped automatically if calls to it fail.`);
            }
          }
        }
      })
      .catch(err => console.warn("[XENA_MODELS] verification failed:", err?.message || err));
  });
}

startServer();
