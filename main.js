// main.js
import express from "express";
import ArubaBankAPI from "./arubabankAPI.js";
import port from "./serverport.js";
import endpointRoutes from "./endpoints.js";
const app = express();


// Middleware to parse JSON and URL-encoded bodies.
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.get("/health", (_request, response) => response.json({ status: "ok" }));
app.use("/api/v1", endpointRoutes);
// POST endpoints at /api/login and /api/v1/login
// Expects a JSON body with username, password, org_uuid, and ab_login_uuid.
const loginHandler = async (req, res) => {
  const { username, password, org_uuid, ab_login_uuid } = req.body;

  if (!username || !password || !org_uuid || !ab_login_uuid) {
    return res.status(400).json({
      error: "Missing required parameters. Please include username, password, org_uuid, and ab_login_uuid in the request body.",
    });
  }

  try {
    const api = new ArubaBankAPI();
    // Pass all four parameters to the login method.
    const loginResponse = await api.login(username, password, org_uuid, ab_login_uuid);
    return res.status(200).json({
      message: "Login successful. Data for sync has been sent to backend.",
      data: loginResponse.data,
    });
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
