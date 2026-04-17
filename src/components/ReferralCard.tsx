"use client";

import { useState } from "react";

interface ReferralEntry {
  email: string;
  joinedAt: string;
  activated: boolean;
  rewarded: boolean;
}

interface ReferralCardProps {
  referralCode: string;
  referralCount: number;
  bonusForms: number;
  totalActivated?: number;
  monthsEarned?: number;
  referrals?: ReferralEntry[];
  proTrialExpiresAt?: string | null;
}

export default function ReferralCard({
  referralCode,
  referralCount,
  bonusForms,
  totalActivated = 0,
  monthsEarned = 0,
  referrals = [],
  proTrialExpiresAt,
}: ReferralCardProps) {
  const [copied, setCopied] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const appUrl = typeof window !== "undefined"
    ? window.location.origin
    : (process.env.NEXT_PUBLIC_APP_URL ?? "https://getformpilot.com");
  const referralUrl = `${appUrl}/?ref=${referralCode}`;

  const hasActiveTrial = proTrialExpiresAt && new Date(proTrialExpiresAt) > new Date();
  const trialExpiry = proTrialExpiresAt
    ? new Date(proTrialExpiresAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : null;

  function handleCopy() {
    navigator.clipboard.writeText(referralUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  function handleShare() {
    const text = `I've been using FormPilot to fill my forms with AI — it's super helpful for immigration, tax, and HR forms. Try it free: ${referralUrl}`;
    if (navigator.share) {
      navigator.share({ text, url: referralUrl }).catch(() => {});
    } else {
      // Fallback: copy text to clipboard
      navigator.clipboard.writeText(text).catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  }

  return (
    <div className="rounded-2xl border border-slate-200 bg-gradient-to-br from-blue-50 to-slate-50 p-5 space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-sm font-semibold text-slate-900">Refer a Friend — Get 1 Month Pro Free</h2>
          <p className="text-xs text-slate-500 mt-0.5">
            When a friend signs up with your link and uploads their first form, you both get 1 month of Pro free.
          </p>
        </div>
        {monthsEarned > 0 && (
          <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-blue-100 px-2.5 py-1 text-xs font-semibold text-blue-700">
            {monthsEarned} month{monthsEarned !== 1 ? "s" : ""} earned
          </span>
        )}
      </div>

      {/* Active trial notice */}
      {hasActiveTrial && (
        <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-green-50 border border-green-200 text-xs text-green-700">
          <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          Pro trial active — expires {trialExpiry}
        </div>
      )}

      {/* Stats row */}
      {referralCount > 0 && (
        <div className="flex items-center gap-4 text-xs text-slate-600">
          <span>
            <span className="font-semibold text-slate-800">{referralCount}</span>{" "}
            {referralCount === 1 ? "friend" : "friends"} joined
          </span>
          {totalActivated > 0 && (
            <span>
              <span className="font-semibold text-slate-800">{totalActivated}</span> activated
            </span>
          )}
          {bonusForms > 0 && (
            <span>
              <span className="font-semibold text-blue-700">+{bonusForms}</span> bonus {bonusForms === 1 ? "form" : "forms"}
            </span>
          )}
        </div>
      )}

      {/* Link copy */}
      <div className="flex items-center gap-2">
        <div className="flex-1 min-w-0 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-600 truncate select-all font-mono">
          {referralUrl}
        </div>
        <button
          onClick={handleCopy}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition-colors active:scale-[0.97]"
        >
          {copied ? (
            <>
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              Copied
            </>
          ) : (
            <>
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                <path d="M5 15H4a2 2 0 01-2-2V4a2 2 0 012-2h9a2 2 0 012 2v1" />
              </svg>
              Copy
            </>
          )}
        </button>
        <button
          onClick={handleShare}
          className="shrink-0 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:border-blue-300 hover:text-blue-600 text-slate-600 text-xs font-semibold transition-colors active:scale-[0.97]"
          title="Share via message"
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="18" cy="5" r="3" />
            <circle cx="6" cy="12" r="3" />
            <circle cx="18" cy="19" r="3" />
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
            <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
          </svg>
          Share
        </button>
      </div>

      {/* Referral history */}
      {referrals.length > 0 && (
        <div>
          <button
            onClick={() => setShowHistory((v) => !v)}
            className="text-xs text-blue-600 hover:text-blue-800 font-medium flex items-center gap-1 transition-colors"
          >
            <svg
              className={`w-3 h-3 transition-transform ${showHistory ? "rotate-90" : ""}`}
              viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
            {showHistory ? "Hide" : "View"} referral history ({referrals.length})
          </button>

          {showHistory && (
            <div className="mt-2 rounded-xl border border-slate-200 bg-white overflow-hidden">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-slate-100 text-left">
                    <th className="px-3 py-2 font-medium text-slate-500">Friend</th>
                    <th className="px-3 py-2 font-medium text-slate-500">Joined</th>
                    <th className="px-3 py-2 font-medium text-slate-500 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {referrals.map((r, i) => (
                    <tr key={i}>
                      <td className="px-3 py-2 text-slate-600 font-mono">{r.email}</td>
                      <td className="px-3 py-2 text-slate-400">
                        {new Date(r.joinedAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.rewarded ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-green-100 text-green-700 font-medium">
                            Rewarded
                          </span>
                        ) : r.activated ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 font-medium">
                            Activated
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-slate-100 text-slate-500 font-medium">
                            Pending
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
