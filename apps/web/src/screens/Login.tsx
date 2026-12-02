import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Alert, Button, Input } from "@dayline/ui";
import { api, ApiError } from "../lib/api";

/** Sign in; on a fresh install (no owner yet) the same card creates the owner with the setup code from the server log. */
const ORIGIN_CODES = new Set(["INVALID_ORIGIN", "MISSING_OR_NULL_ORIGIN", "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED"]);

export function Login({ onDone }: { onDone: () => void }) {
  const setupQ = useQuery({ queryKey: ["setup"], queryFn: api.setup, retry: false });
  const [email, setEmail] = useState(""); const [password, setPassword] = useState(""); const [code, setCode] = useState("");
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false);
  if (setupQ.isLoading) return <div className="login" aria-busy="true" />;
  const setup = setupQ.data?.needed === true;
  // Better Auth signs in only at DAYLINE_PUBLIC_URL: opened anywhere else, the card says so before anything is typed.
  const home = setupQ.data?.url;
  const elsewhere = !!setupQ.data?.origins && !setupQ.data.origins.includes(window.location.origin);
  return (
    <div className="login">
      <form className="flex w-[min(380px,100%)] flex-col gap-3 rounded-panel bg-panel px-7 py-[30px]" onSubmit={async (e) => {
        e.preventDefault(); setBusy(true); setErr(null);
        try {
          if (setup) await api.createOwner(email, password, code); else await api.signIn(email, password);
          onDone();
        } catch (x) {
          if (!(x instanceof ApiError) || x.status >= 500) setErr("Dayline isn't reachable right now.");
          else if (x.status === 429) setErr("Too many tries. Wait a few seconds and try again.");
          // Better Auth refuses a page opened at another address than DAYLINE_PUBLIC_URL (403 with an origin code).
          else if (ORIGIN_CODES.has(x.code)) setErr(`Open Dayline at ${setupQ.data?.url ?? "its public address"} to sign in.`);
          else if (setup && x.code === "SETUP_CODE") setErr("That setup code doesn't match.");
          else if (setup) {
            // Most likely the owner was made elsewhere meanwhile: show sign-in if so.
            const now = await setupQ.refetch();
            setErr(now.data?.needed === false ? null : x.message);
          } else setErr("That email and password don't match.");
        } finally { setBusy(false); }
      }}>
        <h1 className="mb-1.5 flex items-center gap-2.5 text-[22px] font-[650] tracking-[-0.02em]"><span className="brand-mark" aria-hidden /> {setup ? "Set up Dayline" : "Dayline"}</h1>
        {elsewhere && <Alert variant="error">Sign-in works at <a className="underline" href={home}>{home}</a>. To use this address, set DAYLINE_PUBLIC_URL to {window.location.origin} in .env and run docker compose up -d.</Alert>}
        {setup && <>
          <label className="sr-only" htmlFor="setup-code">Setup code</label>
          <Input id="setup-code" autoComplete="one-time-code" autoCapitalize="characters" spellCheck={false} placeholder="Setup code (in the server log)" value={code} onChange={(e) => setCode(e.target.value)} required />
        </>}
        <label className="sr-only" htmlFor="email">Email</label>
        <Input id="email" type="email" autoComplete="username" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        <label className="sr-only" htmlFor="pw">Password</label>
        <Input id="pw" type="password" autoComplete={setup ? "new-password" : "current-password"} minLength={setup ? 10 : undefined} placeholder="Password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        {err && <Alert variant="error">{err}</Alert>}
        <Button variant="primary" className="h-10" disabled={busy} type="submit">{setup ? (busy ? "Creating…" : "Create account") : (busy ? "Signing in…" : "Sign in")}</Button>
      </form>
    </div>
  );
}
