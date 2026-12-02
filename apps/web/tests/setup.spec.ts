import { expect, test } from "@playwright/test";
import { stubApi } from "./stub-api";

// A fresh install (no owner yet): the sign-in card becomes setup, and the account needs the logged setup code.
test("first run creates the owner with the setup code, then opens the app", async ({ page }) => {
  let owner = false;
  const sent: { code: string | null; body: Record<string, unknown> }[] = [];
  await page.route("**/healthz", (r) => r.fulfill({ json: { ok: true, version: "test" } }));
  await page.route("**/api/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (path === "/api/setup") return route.fulfill({ json: { needed: !owner, url: "http://127.0.0.1:4400", origins: ["http://127.0.0.1:4400", "http://127.0.0.1:5173"] } });
    if (path === "/api/auth/sign-up/email") {
      const code = await req.headerValue("x-dayline-setup-code");
      sent.push({ code, body: req.postDataJSON() });
      if (code !== "ABCD-EFGH-JKMN") return route.fulfill({ status: 403, json: { code: "SETUP_CODE", message: "That setup code doesn't match." } });
      owner = true;
      return route.fulfill({ json: { token: "t", user: { id: "u1" } } });
    }
    if (path === "/api/me") {
      if (!owner) return route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED", message: "sign in" } } });
      return route.fulfill({ json: { user: { id: "u1", email: "me@example.test", name: "me", timezone: null }, workspaces: [{ id: "ws1", name: "Personal", timezone: "UTC", role: "owner" }], csrf: "t" } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Set up Dayline" })).toBeVisible();
  await page.getByLabel("Setup code").fill("WRONG-CODE-0000");
  await page.getByLabel("Email").fill("me@example.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("That setup code doesn't match.")).toBeVisible();
  await page.getByLabel("Setup code").fill("ABCD-EFGH-JKMN");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: "Set up Dayline" })).toBeHidden();
  expect(sent.at(-1)).toEqual({ code: "ABCD-EFGH-JKMN", body: { email: "me@example.test", password: "correct-horse-battery", name: "me", timezone: expect.any(String) } });
});

test("an install with an owner shows sign-in", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/setup") return route.fulfill({ json: { needed: false, url: "http://127.0.0.1:4400", origins: ["http://127.0.0.1:4400", "http://127.0.0.1:5173"] } });
    if (path === "/api/me") return route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED", message: "sign in" } } });
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByLabel("Setup code")).toHaveCount(0);
});

test("opened at another address, the card says where sign-in works", async ({ page }) => {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/setup") return route.fulfill({ json: { needed: true, url: "https://dayline.example.test", origins: ["https://dayline.example.test"] } });
    if (path === "/api/me") return route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED", message: "sign in" } } });
    if (path === "/api/auth/sign-up/email") return route.fulfill({ status: 403, json: { code: "INVALID_ORIGIN", message: "Invalid origin" } });
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  // Said before anything is typed, with the way to use this address instead.
  await expect(page.getByRole("link", { name: "https://dayline.example.test" })).toBeVisible();
  await expect(page.getByText("set DAYLINE_PUBLIC_URL to http://127.0.0.1:5173")).toBeVisible();
  await page.getByLabel("Setup code").fill("ABCD-EFGH-JKMN");
  await page.getByLabel("Email").fill("me@example.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByText("Open Dayline at https://dayline.example.test to sign in.")).toBeVisible();
});

test("if the owner was made elsewhere meanwhile, a failed setup turns into sign-in", async ({ page }) => {
  let made = false;
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/setup") return route.fulfill({ json: { needed: !made, url: "http://127.0.0.1:4400", origins: ["http://127.0.0.1:4400", "http://127.0.0.1:5173"] } });
    if (path === "/api/me") return route.fulfill({ status: 401, json: { error: { code: "UNAUTHENTICATED", message: "sign in" } } });
    if (path === "/api/auth/sign-up/email") { made = true; return route.fulfill({ status: 400, json: { code: "FAILED_TO_CREATE_USER", message: "Failed to create user" } }); }
    return route.fulfill({ json: {} });
  });
  await page.goto("/");
  await page.getByLabel("Setup code").fill("ABCD-EFGH-JKMN");
  await page.getByLabel("Email").fill("me@example.test");
  await page.getByLabel("Password").fill("correct-horse-battery");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(page.getByText("Failed to create user")).toHaveCount(0);
});

test("Settings changes the password with the current one", async ({ page }) => {
  await stubApi(page, []);
  const sent: Record<string, unknown>[] = [];
  await page.route("**/api/auth/change-password", async (route) => {
    const body = route.request().postDataJSON();
    sent.push(body);
    if (body.currentPassword !== "first-password-1") return route.fulfill({ status: 400, json: { code: "INVALID_PASSWORD", message: "Invalid password" } });
    return route.fulfill({ json: { token: "t" } });
  });
  await page.goto("/settings");
  await page.getByRole("button", { name: "Change password" }).click();
  await page.getByLabel("Current password").fill("wrong-password-0");
  await page.getByLabel("New password").fill("second-password-2");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("That's not your current password.")).toBeVisible();
  await page.getByLabel("Current password").fill("first-password-1");
  await page.getByRole("button", { name: "Change password" }).click();
  await expect(page.getByText("Password changed")).toBeVisible();
  await expect(page.getByLabel("Current password")).toHaveCount(0);
  expect(sent.at(-1)).toEqual({ currentPassword: "first-password-1", newPassword: "second-password-2", revokeOtherSessions: true });
});
