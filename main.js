// main.js
import { bankSessionTable } from "./bankSessionTable.js";
import express from "express";
import { randomUUID } from "node:crypto";
import { decrypt } from "./cryptoHelpers.js";
import ArubaBankAPI from "./arubabankAPI.js";
import port from "./serverport.js";
import endpointRoutes from "./endpoints.js";
import { requireBankAccess } from "./requireBankAccess.js";
const app = express();


// Middleware to parse JSON and URL-encoded bodies.
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.get("/health", (_request, response) => response.json({ status: "ok" }));
app.use("/api", requireBankAccess);
app.use("/api/v1", endpointRoutes);
// POST endpoints at /api/login and /api/v1/login
// Expects a JSON body with username, password, org_uuid, and ab_login_uuid.
const loginHandler = async (req, res) => {
  const { username, password, org_uuid, ab_login_uuid, purpose } = req.body;
  const table = bankSessionTable(purpose);
  if (!table) return res.status(400).json({ error: "Invalid bank login purpose." });

  if ((username !== undefined && (typeof username !== "string" || !username.trim())) || typeof password !== "string" || !password) {
    return res.status(400).json({
      error: "Bank username and password or token are required.",
    });
  }

  try {
    const api = new ArubaBankAPI();
    const { data: connection, error } = await api.supabase.from(table)
      .select("ab_login_uuid, username_encrypted").eq("org_uuid", org_uuid).maybeSingle();
    if (error) throw error;
    const connectionUuid = ab_login_uuid || connection?.ab_login_uuid || randomUUID();
    if (connection && connection.ab_login_uuid !== connectionUuid) {
      return res.status(409).json({ error: "This organization already has a bank connection." });
    }
    const bankUsername = username?.trim() || (connection?.username_encrypted && decrypt(connection.username_encrypted));
    if (!bankUsername) return res.status(400).json({ error: "Enter a bank username for this connection." });
    const otherTable = bankSessionTable(purpose === "automatic" ? "manual" : "automatic");
    const { data: other, error: otherError } = await api.supabase.from(otherTable)
      .select("username_encrypted").eq("org_uuid", org_uuid).maybeSingle();
    if (otherError) throw otherError;
    if (other?.username_encrypted && decrypt(other.username_encrypted).trim().toLowerCase() === bankUsername.trim().toLowerCase()) {
      return res.status(409).json({ code: "BANK_LOGIN_PURPOSE_CONFLICT", error: "Use a different Aruba Bank username for automatic imports and manual banking." });
    }
    await api.login(bankUsername, password, org_uuid, connectionUuid, purpose);
    return res.status(200).json({ ab_login_uuid: connectionUuid });
  } catch (error) {
    if (error.code === "BANK_LOGIN_TOKEN_MISSING") {
      return res.status(502).json({ error: error.message });
    }
    return res.status(500).json({ error: "Login failed." });
  }
};

app.post("/api/login", loginHandler);
app.post("/api/v1/login", loginHandler);

// Start the Express server.
const host = process.env.AB_PROOF_BROWSER === "1" ? "127.0.0.1" : "0.0.0.0";
app.listen(port, host, () => {
  console.log(`Server is running on port ${port}`);
});
