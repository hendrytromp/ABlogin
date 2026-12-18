import { createClient } from "@supabase/supabase-js";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function requireBankAccess(req, res, next) {
  res.set("Cache-Control", "private, no-store");

  const token = req.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return res.status(401).json({ error: "Sign in to use AB Connect." });

  const isLogin = req.method === "POST" && ["/login", "/v1/login"].includes(req.path.replace(/\/$/, "").toLowerCase());
  const orgUuid = isLogin ? req.body?.org_uuid : req.query.org_uuid;
  if (typeof orgUuid !== "string" || !uuid.test(orgUuid)) {
    return res.status(400).json({ error: "A valid organization is required." });
  }

  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_KEY, {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) return res.status(401).json({ error: "Sign in to use AB Connect." });

    const { data: allowed, error } = await supabase.rpc("workspace_ab_connect_access", { p_org: orgUuid });
    if (error) return res.status(503).json({ error: "Could not verify AB Connect access." });
    if (allowed !== true) return res.status(403).json({ error: "AB Connect access required." });
  } catch {
    return res.status(503).json({ error: "Could not verify AB Connect access." });
  }

  return next();
}
