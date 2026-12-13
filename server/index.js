
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const path = require("path");
const fs = require("fs");

const pool = require("./db");
const authenticateToken = require("./middleware/auth");

const app = express();

// Prevent duplicate worker startup.
let workerStarted = false;
let shuttingDown = false;

// =====================================
// SECURITY
// =====================================

app.use(
  helmet({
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
  })
);

app.use(
  cors({
    origin: process.env.CLIENT_URL || "http://localhost:5173"
  })
);

app.use(express.json({ limit: "1mb" }));

// =====================================
// ROUTES
// =====================================

// Authentication
app.use("/api/auth", require("./routes/auth"));

// Unsubscribe (public)
app.use("/api/unsubscribe", require("./routes/unsubscribe"));

// Campaign routes
const campaignsRouter = require("./routes/campaigns");

app.use(
  "/api/campaigns",
  authenticateToken,
  campaignsRouter
);

// Contacts (protected)
app.use(
  "/api/contacts",
  authenticateToken,
  require("./contacts")
);

// =====================================
// HEALTH CHECK
// =====================================

app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    application: "Wespa Mail Marketing",
    worker: workerStarted ? "started" : "not_started"
  });
});

// =====================================
// DATABASE HEALTH
// =====================================

app.get("/api/health/db", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() AS time");

    res.json({
      status: "connected",
      database: "PostgreSQL",
      time: result.rows[0].time
    });

  } catch (error) {
    console.error("Database health error:", error.message);

    res.status(503).json({
      status: "disconnected",
      message: "Database connection failed"
    });
  }
});

// =====================================
// DATABASE SCHEMA INSPECTION
// =====================================

app.get(
  "/api/health/db-schema",
  authenticateToken,
  async (req, res) => {
    try {
      const columns = await pool.query(`
        SELECT column_name, data_type, is_nullable
        FROM information_schema.columns
        WHERE table_schema = 'public'
        AND table_name = 'contacts'
        ORDER BY ordinal_position
      `);

      const indexes = await pool.query(`
        SELECT indexname, indexdef
        FROM pg_indexes
        WHERE schemaname = 'public'
        AND tablename = 'contacts'
      `);

      res.json({
        table: "contacts",
        columns: columns.rows,
        indexes: indexes.rows
      });

    } catch (error) {
      console.error("Schema error:", error.message);

      res.status(500).json({
        error: "Could not inspect contacts table"
      });
    }
  }
);

// =====================================
// UNKNOWN API ROUTES
// =====================================

app.use("/api", (req, res) => {
  res.status(404).json({
    error: "API endpoint not found"
  });
});

// =====================================
// PRODUCTION FRONTEND
// =====================================

const distPath = path.join(__dirname, "..", "dist");
const indexFile = path.join(distPath, "index.html");

if (fs.existsSync(indexFile)) {
  app.use(express.static(distPath));

  app.get("/{*path}", (req, res) => {
    res.sendFile(indexFile);
  });

} else {
  app.get("/", (req, res) => {
    res.status(503).send(
      "Frontend build not found. Run npm run build."
    );
  });
}

// =====================================
// ERROR HANDLER
// =====================================

app.use((err, req, res, next) => {
  console.error("Server error:", err.message);

  if (res.headersSent) {
    return next(err);
  }

  res.status(500).json({
    error: "Internal server error"
  });
});

// =====================================
// START SERVER
// =====================================

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, "0.0.0.0", async () => {
  console.log(`Wespa API running on port ${PORT}`);

  // Start campaign worker only once.
  if (workerStarted) return;

  try {
    if (typeof campaignsRouter.startWorker !== "function") {
      console.warn(
        "Campaign worker startup skipped: startWorker() is not exported."
      );
      return;
    }

    await campaignsRouter.startWorker();

    workerStarted = true;

    console.log("Wespa campaign worker started.");

  } catch (error) {
    console.error(
      "Campaign worker startup failed:",
      error.message
    );
  }
});

// =====================================
// GRACEFUL SHUTDOWN
// =====================================

async function shutdown(signal) {
  if (shuttingDown) return;

  shuttingDown = true;

  console.log(`${signal} received. Shutting down Wespa...`);

  // Allow the server to stop accepting new requests.
  server.close(async (serverError) => {
    if (serverError) {
      console.error("HTTP shutdown error:", serverError.message);
    }

    try {
      // Close the campaign worker if supported.
      if (typeof campaignsRouter.stopWorker === "function") {
        await campaignsRouter.stopWorker();
      }

      // Close PostgreSQL pool.
      await pool.end();

      console.log("Wespa shutdown completed.");

      process.exit(0);

    } catch (error) {
      console.error("Shutdown error:", error.message);
      process.exit(1);
    }
  });

  // Prevent hanging indefinitely during shutdown.
  setTimeout(() => {
    console.error("Shutdown timeout. Forcing exit.");
    process.exit(1);
  }, 10000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
