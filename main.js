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
  const { username, password, org_uuid, entity_uuid, ab_login_uuid, purpose, login_mode } = req.body;
  const table = bankSessionTable(purpose);
  if (!table) return res.status(400).json({ error: "Invalid bank login purpose." });
  if (login_mode !== undefined && !["create", "edit", "saved"].includes(login_mode)) {
    return res.status(400).json({ error: "Invalid AB login action." });
  }
  if (!entity_uuid) return res.status(400).json({ error: "Select an entity to sign in." });

  if ((username !== undefined && (typeof username !== "string" || !username.trim())) || typeof password !== "string" || !password) {
    return res.status(400).json({
      error: "Bank username and password or token are required.",
    });
  }

  try {
    const api = new ArubaBankAPI();
    const { data: connection, error } = await api.supabase.from(table)
      .select("ab_login_uuid, username_encrypted, cookie").eq("org_uuid", org_uuid).eq("entity_uuid", entity_uuid).maybeSingle();
    if (error) throw error;
    if (login_mode === "create" && connection?.username_encrypted) {
      return res.status(409).json({ error: "This entity already has a login of that type." });
    }
    if ((login_mode === "saved" || login_mode === "edit") && !connection?.username_encrypted) {
      return res.status(409).json({ error: "This login no longer exists. Refresh the connection table." });
    }
    const connectionUuid = ab_login_uuid || connection?.ab_login_uuid || randomUUID();
    if (connection && connection.ab_login_uuid !== connectionUuid) {
      return res.status(409).json({ error: "This organization already has a bank connection." });
    }
    const bankUsername = username?.trim() || (connection?.username_encrypted && decrypt(connection.username_encrypted));
    if (!bankUsername) return res.status(400).json({ error: "Enter a bank username for this connection." });
    await api.login(bankUsername, password, org_uuid, connectionUuid, purpose, entity_uuid, connection);
    return res.status(200).json({ ab_login_uuid: connectionUuid });
  } catch (error) {
    if (error.code === "BANK_LOGIN_CHANGED") {
      return res.status(409).json({ error: "The login changed during sign-in. Refresh and try again." });
    }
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
