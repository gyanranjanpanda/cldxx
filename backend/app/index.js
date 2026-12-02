import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import cookieParser from "cookie-parser";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

import connectDB from "./config/db.js";
import redis from "../shared/redis/redis.js";
import { protect } from "./middlewares/auth.middleware.js";
import { injectUser } from "./middlewares/injectUser.js";
import { withSovereignPolicy } from "./utils/sovereignPolicy.js";
import { requireInternalKey } from "./middlewares/internal.middleware.js";
import { getCurrentUser } from "./controllers/user.controller.js";
import { proxyWithUser } from "./utils/proxyWithHeaders.js";

import authRouter from "./modules/auth/routes/auth.routes.js";
import chatRouter from "./modules/chat/routes/chat.routes.js";
import billingRouter from "./modules/billing/routes/billing.routes.js";
import internalRouter from "./routes/internal.routes.js";
import speechRouter from "./modules/speech/routes/speech.routes.js";
import mcpRouter from "./modules/mcp/routes/mcp.routes.js";
import keysRouter from "./modules/keys/routes/keys.routes.js";
import inviteRouter from "./modules/invite/routes/invite.routes.js";
import sharedRouter from "./modules/invite/routes/shared.routes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, ".env") });
dotenv.config();

const AGENT_SERVICE = process.env.AGENT_SERVICE || "http://127.0.0.1:8003";
const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

const allowedOrigins = new Set([
  process.env.FRONTEND_URL,
  ...(process.env.ALLOWED_ORIGINS || "").split(",").map((origin) => origin.trim()),
  "http://localhost:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:5174",
].filter(Boolean));

// A local Sovereign install binds to 127.0.0.1, but browsers can open the same
// service as localhost. Those are different origins even though they reach the
// same loopback interface. Accept the matching alias on this deployment's port.
if (process.env.SOVEREIGN_ONLY === "true") {
  try {
    const frontendOrigin = new URL(FRONTEND_URL);
    const alias = frontendOrigin.hostname === "127.0.0.1"
      ? "localhost"
      : frontendOrigin.hostname === "localhost" ? "127.0.0.1" : null;
    if (alias) {
      frontendOrigin.hostname = alias;
      allowedOrigins.add(frontendOrigin.origin);
    }
  } catch {
    // The configured origin remains in the allowlist and fails closed otherwise.
  }
}

const app = express();
const port = Number(process.env.PORT) || 8000;

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      return callback(new Error("CORS origin not allowed: " + origin));
    },
    credentials: true,
  })
);
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  })
);
app.use(morgan("dev"));
app.use(cookieParser());

// The agent proxy has to see the raw stream, so JSON parsing is mounted per
// route rather than globally — parsing the body here would leave the proxied
// request hanging with nothing left to forward.
const json = express.json();

app.get("/", (req, res) => {
  res.status(200).json({ service: "cldx-app", status: "ok" });
});

app.use("/api/auth", json, authRouter);
app.use("/api/me", protect, getCurrentUser);
app.use("/api/chat", protect, injectUser, withSovereignPolicy, json, chatRouter);
if (process.env.BILLING_ENABLED !== "false") {
  app.use("/api/billing", protect, injectUser, json, billingRouter);
}
app.use("/api/mcp", protect, injectUser, json, mcpRouter);
if (process.env.SOVEREIGN_ONLY !== "true") {
  app.use("/api/keys", protect, injectUser, json, keysRouter);
  app.use("/api/invites", protect, injectUser, json, inviteRouter);

  // Guest links authenticate with their own scoped token.
  app.use("/api/shared", json, sharedRouter);

  // The speech route reads a raw audio blob.
  app.use("/api/speech", protect, speechRouter);
}

// Agent stays a separate process: puppeteer, langchain and the exporters have a
// different memory/CPU profile and much slower deploys than the CRUD above.
app.use("/api/agent", protect, withSovereignPolicy, proxyWithUser(AGENT_SERVICE));
app.use("/api/transfer", protect, withSovereignPolicy,
  proxyWithUser(AGENT_SERVICE, { preservePath: true, bodyLimit: "128mb" }));

// Sovereign artefacts are written to the agent's local disk instead of S3, so
// the agent serves them -- but in a sealed deployment the agent is on a network
// with no route to a browser, and it is the gateway that staff can reach. So the
// download comes through here.
//
// `protect` is the point: a browser following a download link cannot attach the
// internal identity header, but it does send its cookie to this origin, so the
// link's unguessability stops being the only control. The agent then checks the
// artefact belongs to the user this proxy names.
app.use("/artifacts", protect, proxyWithUser(AGENT_SERVICE, { preservePath: true }));

app.use("/internal", requireInternalKey, json, internalRouter);

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || "Internal server error"
  });
});

const start = async () => {
  try {
    await connectDB();
    await Promise.race([
      redis.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Redis startup timeout")), 10000))
    ]);
  } catch (error) {
    console.error("❌ Gateway dependencies unavailable:", error.message);
    process.exit(1);
  }

  app.listen(port, "0.0.0.0", () => {
    console.log(`cldx app running on ${port}`);
  });
};

start();
