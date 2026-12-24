import { bankSessionTable } from "./bankSessionTable.js";

async function hasEnabledSchedule(supabase, orgUuid, entityUuid, connectionId) {
  const { data: accounts, error } = await supabase.from("bank_feed_linked_accounts")
    .select("bank_account_number").match({ org_uuid: orgUuid, entity_uuid: entityUuid });
  if (error) throw error;
  const { data: schedules, error: scheduleError } = await supabase.from("bank_feed_schedules")
    .select("source_account_number").match({ org_uuid: orgUuid, enabled: true })
    .in("source_account_number", ["", ...accounts.map(account => account.bank_account_number)]);
  if (scheduleError) throw scheduleError;
  if (schedules.some(schedule => schedule.source_account_number !== "")) return true;
  if (!schedules.length) return false;

  // The legacy workspace-wide schedule can only resolve a single automatic login.
  const { data: connections, error: connectionError } = await supabase.from(bankSessionTable("automatic"))
    .select("ab_login_uuid").eq("org_uuid", orgUuid).limit(2);
  if (connectionError) throw connectionError;
  return connections.length === 1 && connections[0].ab_login_uuid === connectionId;
}

export async function sendBankSyncAlert(supabase, { orgUuid, connectionId, entityUuid, expired, bankStatus, label, runId }) {
  if (!runId && (!connectionId || !entityUuid)) return;
  const alertTable = runId ? "bank_feed_schedules" : bankSessionTable("automatic");
  const owner = runId ? { org_uuid: orgUuid, active_run_uuid: runId } : { org_uuid: orgUuid, ab_login_uuid: connectionId };
  const scope = runId ? { ...owner, enabled: true } : { ...owner, cron_active: true };
  let claim = null;
  let delivered = false;
  try {
    if (!runId && !await hasEnabledSchedule(supabase, orgUuid, entityUuid, connectionId)) return;
    const timestamp = new Date().toISOString();
    const { data: claimed, error: claimError } = await supabase.from(alertTable)
      .update({ session_alert_sent_at: timestamp }).match(scope)
      .is("session_alert_sent_at", null).select("session_alert_sent_at").maybeSingle();
    if (claimError) throw claimError;
    if (!claimed) return;
    claim = claimed.session_alert_sent_at;
    const { data: admins, error: adminError } = await supabase.from("users").select("email")
      .eq("org_uuid", orgUuid).eq("status", "ACTIVE").or("app_admin.eq.true,role.eq.ADMIN");
    if (adminError) throw adminError;
    const recipients = [...new Set((admins ?? []).map(admin => admin.email?.trim().toLowerCase())
      .filter(email => email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)))];
    if (!recipients.length) throw new Error("No active workspace admin has a valid email address.");
    const [to, ...bcc] = recipients;
    const login = "automatic";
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
        .match({ ...owner, session_alert_sent_at: claim });
      if (error) console.error("Could not release the bank session alert.", error.code);
    }
  }
}
