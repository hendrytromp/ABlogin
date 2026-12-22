export function bankSessionTable(purpose) {
  if (purpose === undefined || purpose === "manual") return "ab_login_details";
  if (purpose === "automatic") return "ab_automatic_login_details";
  return null;
}
