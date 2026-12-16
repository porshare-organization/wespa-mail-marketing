require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const pool = require("./db");
const authenticateToken = require("./middleware/auth");
const campaignsRouter = require("./routes/campaigns");

const app = express();
let workerStarted = false;
let shuttingDown = false;
let shutdownPromise = null;
const PORT = Number(process.env.PORT) || 3000;

app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:", "https:"],
      fontSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'", "https:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      frameAncestors: ["'none'"]
    }
  }
}));
app.use(cors({ origin: process.env.CLIENT_URL || "http://localhost:5173" }));
app.use(express.json({ limit: "1mb" }));

app.use("/api/auth", require("./routes/auth"));
app.use("/api/unsubscribe", require("./routes/unsubscribe"));
app.use("/api/campaigns", authenticateToken, campaignsRouter);
app.use("/api/contacts", authenticateToken, require("./contacts"));

app.get("/api/health", (req, res) => res.status(200).json({
  status: "online",
  application: "Wespa Mail Marketing",
  worker: workerStarted ? "started" : "not_started",
  shuttingDown
}));

app.get("/api/health/db", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() AS time");
    res.json({ status: "connected", database: "PostgreSQL", time: result.rows[0].time });
  } catch (error) {
    console.error("Database health error:", { message: error.message, code: error.code });
    res.status(503).json({ status: "disconnected", message: "Database connection failed" });
  }
});

app.get("/api/health/db-schema", authenticateToken, async (req, res) => {
  try {
    const [columns, indexes] = await Promise.all([
      pool.query(`SELECT column_name, data_type, is_nullable
                  FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'contacts'
                  ORDER BY ordinal_position`),
      pool.query(`SELECT indexname, indexdef FROM pg_indexes
                  WHERE schemaname = 'public' AND tablename = 'contacts'`)
    ]);
    res.json({ table: "contacts", columns: columns.rows, indexes: indexes.rows });
  } catch (error) {
    console.error("Schema inspection error:", error.message);
    res.status(500).json({ error: "Could not inspect contacts table" });
  }
});

app.use("/api", (req, res) => res.status(404).json({ error: "API endpoint not found" }));

const distPath = path.join(__dirname, "..", "dist");
const indexFile = path.join(distPath, "index.html");
if (fs.existsSync(indexFile)) {
  app.use(express.static(distPath));
  // Express 5 path syntax. If this project uses Express 4, replace with app.get("*", ...).
  app.get("/{*path}", (req, res) => res.sendFile(indexFile));
} else {
  app.get("/", (req, res) => res.status(503).send("Frontend build not found. Run npm run build."));
}

app.use((err, req, res, next) => {
  console.error("Server error:", { message: err.message, code: err.code });
  if (res.headersSent) return next(err);
  res.status(500).json({ error: "Internal server error" });
});

async function startCampaignWorker() {
  if (workerStarted || shuttingDown) return;
  try {
    campaignsRouter.startWorker();
    workerStarted = true;
  } catch (error) {
    workerStarted = false;
    console.error("Campaign worker startup failed:", { message: error.message, code: error.code });
  }
}

const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Wespa API running on port ${PORT}`);
  await startCampaignWorker();
});
server.on("error", error => {
  console.error("HTTP server error:", error.message);
  process.exitCode = 1;
});

function shutdown(signal) {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  console.log(`${signal} received. Shutting down Wespa...`);
  shutdownPromise = (async () => {
    try {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      if (typeof campaignsRouter.stopWorker === "function") await campaignsRouter.stopWorker();
      workerStarted = false;
      try {
        const mailModule = require("./mail");
        if (typeof mailModule.closeTransport === "function") mailModule.closeTransport();
      } catch (error) {
        console.error("SMTP shutdown error:", error.message);
      }
      await pool.end();
      console.log("Wespa shutdown completed.");
      process.exitCode = 0;
    } catch (error) {
      console.error("Shutdown failure:", error.message);
      process.exitCode = 1;
    }
  })();
  return shutdownPromise;
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", reason => console.error("Unhandled promise rejection:", reason));
