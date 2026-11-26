"use client";

import React, { useEffect, useState, useTransition } from "react";
import Link from "next/link";
import { CheckCircle2, KeyRound } from "lucide-react";
import { createBrowserSupabase } from "@/lib/supabase/client";

/**
 * Landing page for Supabase password-recovery links.
 *
 * The emailed link goes through /auth/callback which exchanges the recovery
 * code for a session, then redirects here. The user is therefore already
 * signed in and we only need to set the new password via updateUser.
 */
export function ResetPasswordView() {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [hasSession, setHasSession] = useState<boolean | null>(null);
  const [isPending, startTransition] = useTransition();

  useEffect(() => {
    const supabase = createBrowserSupabase();
    supabase.auth.getSession().then(({ data }) => {
      setHasSession(Boolean(data.session));
    });
  }, []);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    if (password.length < 6) {
      setErrorMsg("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      setErrorMsg("Passwords do not match.");
      return;
    }
    startTransition(async () => {
      try {
        const supabase = createBrowserSupabase();
        const { error } = await supabase.auth.updateUser({ password });
        if (error) {
          setErrorMsg(error.message);
          return;
        }
        setDone(true);
      } catch (error) {
        setErrorMsg(error instanceof Error ? error.message : "Could not update the password.");
      }
    });
  };

  return (
    <div className="min-h-[70vh] flex items-center justify-center px-4 py-12">
      <div className="w-full max-w-sm bg-white rounded-3xl shadow-xl border border-slate-200 p-6 space-y-4">
        <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-800 flex items-center justify-center mx-auto shadow-inner">
          {done ? <CheckCircle2 className="w-7 h-7" /> : <KeyRound className="w-7 h-7" />}
        </div>

        {done ? (
          <>
            <div className="text-center">
              <h1 className="text-base font-black text-slate-900">Password updated</h1>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                You are signed in with your new password. Use it next time you log in.
              </p>
            </div>
            <div className="space-y-2">
              <Link
                href="/account"
                className="block w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold text-center"
              >
                Go to my account
              </Link>
              <Link
                href="/store"
                className="block w-full py-2.5 rounded-xl border border-slate-200 text-slate-700 hover:bg-slate-50 text-xs font-bold text-center"
              >
                Open the store portal
              </Link>
            </div>
          </>
        ) : (
          <>
            <div className="text-center">
              <h1 className="text-base font-black text-slate-900">Set a new password</h1>
              <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                Choose a new password for your Stillgood account.
              </p>
            </div>

            {hasSession === false && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold">
                This reset link has expired or was already used. Go back to the login screen and tap
                &ldquo;Forgot password?&rdquo; to get a fresh link.
              </div>
            )}

            {errorMsg && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
                {errorMsg}
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-3">
              <div>
                <label className="text-[11px] font-bold text-slate-500 block mb-1">New password</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="At least 6 characters"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="text-[11px] font-bold text-slate-500 block mb-1">Confirm new password</label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Repeat the password"
                  className="w-full bg-slate-50 border border-slate-200 rounded-xl px-3 py-2.5 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={isPending || hasSession === false}
                className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold disabled:opacity-60"
              >
                {isPending ? "Saving…" : "Save new password"}
              </button>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
