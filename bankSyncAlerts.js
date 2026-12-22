import { bankSessionTable } from "./bankSessionTable.js";

export async function clearBankSessionAlert(supabase, orgUuid, purpose, connectionId) {
  const { error } = await supabase.from(bankSessionTable(purpose))
    .update({ session_alert_sent_at: null })
    .match({ org_uuid: orgUuid, ab_login_uuid: connectionId }).not("session_alert_sent_at", "is", null);
  if (error) console.error("Could not reset the bank session alert.", error.code);
}

export async function sendBankSyncAlert(supabase, { orgUuid, purpose, connectionId, expired, bankStatus, label, runId }) {
  const table = bankSessionTable(purpose);
  const alertTable = connectionId ? table : "bank_feed_schedules";
  const scope = connectionId ? { org_uuid: orgUuid, ab_login_uuid: connectionId } : { org_uuid: orgUuid, active_run_uuid: runId };
  let claim = null;
  let delivered = false;
  try {
    if (expired && (connectionId || runId)) {
      const timestamp = new Date().toISOString();
      const { data, error } = await supabase.from(alertTable)
        .update({ session_alert_sent_at: timestamp }).match(scope)
        .is("session_alert_sent_at", null).select("session_alert_sent_at").maybeSingle();
      if (error) throw error;
      if (!data) return;
      claim = data.session_alert_sent_at;
    }
    const { data: admins, error: adminError } = await supabase.from("users").select("email")
      .eq("org_uuid", orgUuid).eq("status", "ACTIVE").or("app_admin.eq.true,role.eq.ADMIN");
    if (adminError) throw adminError;
    const recipients = [...new Set((admins ?? []).map(admin => admin.email?.trim().toLowerCase())
      .filter(email => email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))];
    if (!recipients.length) throw new Error("No active workspace admin has a valid email address.");
    const [to, ...bcc] = recipients;
    const login = purpose === "automatic" ? "automatic" : "manual";
    const id = typeof connectionId === "string" && /^[0-9a-f-]{36}$/i.test(connectionId) ? connectionId : null;
    const { data, error } = await supabase.functions.invoke("send-email", { body: {
      to, ...(bcc.length ? { bcc } : {}), fromName: "Xonix Bank Feed", replyToEmail: to,
      subject: expired ? "Aruba Bank " + login + " login needs attention" : label + " failed",
      html: (expired
        ? "<p>The Aruba Bank " + login + " session or token is invalid or expired.</p>"
        : "<p>" + label + " failed" + (Number.isInteger(bankStatus) ? " (HTTP " + bankStatus + ")" : "") + ".</p>")
        + (id ? "<p>Connection ID " + id + "</p>" : "")
        + '<p>Open <a href="https://app.xonix.co/dashboard/integration/ab-connect">AB Connect</a> '
        + (expired ? "and sign in again with the " + login + " login." : "and check the connection or import log.") + "</p>",
    } });
    if (error || data?.success !== true) throw new Error("Bank Feed email delivery failed.");
    delivered = true;
  } catch {
    console.error("Could not send an Aruba Bank sync alert.");
  } finally {
    if (claim && !delivered) {
      const { error } = await supabase.from(alertTable).update({ session_alert_sent_at: null })
        .match({ ...scope, session_alert_sent_at: claim });
      if (error) console.error("Could not release the bank session alert.", error.code);
    }
  }
}
