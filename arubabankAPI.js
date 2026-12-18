// arubabankAPI.js
import axios from "axios";
import { wrapper } from "axios-cookiejar-support";
import { CookieJar } from "tough-cookie";
import { createClient } from "@supabase/supabase-js";
import dotenv from "dotenv";
import { encrypt } from "./cryptoHelpers.js";
// import { getLoginDetails } from "./endpoints.js"; // or the correct file
// Load environment variables from the .env file
dotenv.config();

class ArubaBankAPI {
  constructor() {
    this.serverUrl = "https://onlinebank.arubabank.com/";
    this.headers = {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/81.0.4044.122 Safari/537.36",
    };

    // Get Supabase credentials from environment variables.
    const supabaseUrl = process.env.SUPABASE_URL;
    const supabaseKey = process.env.SUPABASE_KEY;

    if (!supabaseUrl || !supabaseKey) {
      console.error(
        "Error: SUPABASE_URL or SUPABASE_KEY environment variable is missing."
      );
      process.exit(1);
    }
    this.supabase = createClient(supabaseUrl, supabaseKey);

    // Create a cookie jar and an axios instance with cookie jar support.
    this.cookieJar = new CookieJar();
    this.client = wrapper(
      axios.create({
        jar: this.cookieJar,
        withCredentials: true,
        headers: this.headers,
      })
    );
  }

  getUrl(page = null) {
    return page ? `${this.serverUrl}${page}` : this.serverUrl;
  }

  async cookieJarToString() {
    // Get cookies for the server URL
    const cookies = await this.cookieJar.getCookies(this.serverUrl);
    const cookieObj = {};
    cookies.forEach((cookie) => {
      cookieObj[cookie.key] = cookie.value;
    });
    const cookieParts = [];
    // Add critical cookies in the correct order.
    if (cookieObj["BRSESSION"]) {
      cookieParts.push(`BRSESSION=${cookieObj["BRSESSION"]}`);
      delete cookieObj["BRSESSION"];
    }
    if (cookieObj[".BRAUTH"]) {
      cookieParts.push(`.BRAUTH=${cookieObj[".BRAUTH"]}`);
      delete cookieObj[".BRAUTH"];
    }
    if (cookieObj["TrxStsTrack"]) {
      cookieParts.push(`TrxStsTrack=${cookieObj["TrxStsTrack"]}`);
      delete cookieObj["TrxStsTrack"];
    }
    // Append the remaining cookies.
    for (const key in cookieObj) {
      cookieParts.push(`${key}=${cookieObj[key]}`);
    }
    return cookieParts.join("; ");
  }


  async login(username, password, org_uuid, ab_login_uuid) {
    try {
      // STEP 1: Get the page and token
      const response = await this.client.get(this.getUrl());
      const { appStateHtml, hasVerificationInput } = readVerificationFields(response.data);

      const hiddenToken = extractVerificationToken(appStateHtml);
      if (!hiddenToken) {
        console.warn("Unexpected bank login page", {
          status: response.status,
          contentType: response.headers?.["content-type"],
          hasAppState: appStateHtml !== null,
          appStateLength: appStateHtml?.trim().length ?? 0,
          usesLegacyQuoteEncoding: appStateHtml?.includes("&q;") ?? false,
          mentionsVerificationToken: /requestverificationtoken|antiforgery|csrf/i.test(appStateHtml ?? ""),
          hasJsonValueField: /"value"\s*:/.test(appStateHtml ?? ""),
          hasVerificationInput,
          redirected: Boolean(response.request?.res?.responseUrl &&
            response.request.res.responseUrl !== response.config?.url),
        });
        const error = new Error("Bank login page did not provide the expected verification token.");
        error.code = "BANK_LOGIN_TOKEN_MISSING";
        throw error;
      }


      const cookies = await this.cookieJar.getCookies(this.serverUrl);
      const cookieToken = cookies.find(c => c.key === "__RequestVerificationToken")?.value || "";

      this.headers["__RequestVerificationToken"] = hiddenToken;
      this.headers["X-Verification-Token-Cookie"] = cookieToken;

      // STEP 2: Perform login
      const params = new URLSearchParams();
      params.append("username", username);
      params.append("tokentype", "softToken");
      params.append("password", password);

      const loginUrl = this.getUrl("api/v2/account/login");
      await this.client.post(loginUrl, params, {
        headers: {
          ...this.headers,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      });

      // STEP 3: Save encrypted login details to Supabase
      const allCookies = await this.cookieJarToString();
      await this.saveLoginDetailsToSupabase(allCookies, hiddenToken, org_uuid, ab_login_uuid);

      // ✅ STEP 4: Fetch account overview (we’ll get accountId from here)
      const overviewUrl = `http://localhost:3000/api/v1/accountoverview`;
      const overviewRes = await axios.get(overviewUrl, {
        params: { org_uuid, ab_login_uuid },
      });

      const portfolios = overviewRes.data?.portfolios || [];
      if (portfolios.length > 0) {
        const products = portfolios[0]?.products || [];
        if (products.length > 0) {
          const accountId = products[0].accountId;

          // ✅ STEP 5: Save accountId to Supabase
          const { error: updateErr } = await this.supabase
            .from("ab_login_details")
            .update({ accountId })
            .match({ org_uuid, ab_login_uuid });

          if (updateErr) {
            console.error("❌ Failed to update accountId:", updateErr.message);
          } else {
            console.log(`✅ Saved accountId for ${ab_login_uuid}`);
          }
        }
      }

      return true;
    } catch (error) {
      throw error;
    }
  }

/**
 * Inserts or updates the login details for a specific organization.
 * Encrypts the token and cookie before saving.
 * Uses upsert so that if a record exists with the same org_uuid and ab_login_uuid, it is updated.
 */
async saveLoginDetailsToSupabase(cookies, token, org_uuid, ab_login_uuid) {
  try {
    if (!cookies || typeof cookies !== "string") {
      throw new Error("Missing or invalid cookies before encryption");
    }

    if (!token || typeof token !== "string") {
      throw new Error("Missing or invalid token before encryption");
    }

    // Optional: log a preview (slice to keep log small)
    console.log("🔒 Encrypting cookie preview:", cookies.slice(0, 50));
    console.log("🔒 Encrypting token preview:", token.slice(0, 50));

    const encryptedCookie = encrypt(cookies);
    const encryptedToken = encrypt(token);

    const data = {
      cookie: encryptedCookie,
      token: encryptedToken,
      org_uuid,
      ab_login_uuid,
    };

    const { data: supaData, error } = await this.supabase
      .from("ab_login_details")
      .upsert([data], { onConflict: ["org_uuid", "ab_login_uuid"] });

    if (error) {
      console.error("❌ Error saving to backend:", error.message);
    } else {
      console.log(`✅ Encrypted login saved for ${ab_login_uuid}`);
    }
    } catch (error) {
      console.error("❌ Exception while saving encrypted login:", error.message);
      process.exit(1);
    }
  }
}

export default ArubaBankAPI;
import { extractVerificationToken, readVerificationFields } from "./verificationToken.js";
