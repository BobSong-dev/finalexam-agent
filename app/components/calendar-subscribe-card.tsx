"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * F6 · PART A：学习计划页「订阅日历」卡片（自包含拉取）。
 * token 明文只在生成响应中出现一次；重新生成立即撤销旧地址。
 * 服务端只保存哈希，审计不记录 token。
 */
export default function CalendarSubscribeCard() {
  const [enabled, setEnabled] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const response = await fetch("/api/calendar/token", { cache: "no-store" });
        if (!response.ok) return;
        const payload = (await response.json()) as { enabled?: boolean };
        if (!cancelled) setEnabled(Boolean(payload.enabled));
      } catch {
        // 静默：订阅是可选功能。
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  const issue = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/calendar/token", { method: "POST" });
      if (!response.ok) {
        setError("生成订阅地址失败，请稍后重试。");
        return;
      }
      const payload = (await response.json()) as { token?: string };
      if (payload.token) {
        setToken(payload.token);
        setEnabled(true);
      }
    } catch {
      setError("生成订阅地址失败，请稍后重试。");
    } finally {
      setBusy(false);
    }
  }, [busy]);

  const subscribeUrl =
    token && typeof window !== "undefined"
      ? `${window.location.origin}/api/calendar.ics?token=${encodeURIComponent(token)}`
      : null;

  const copy = async () => {
    if (!subscribeUrl) return;
    try {
      await navigator.clipboard.writeText(subscribeUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setError("复制失败，请手动选择地址复制。");
    }
  };

  return (
    <section className="calendar-card">
      <div className="card-top">
        <div>
          <p className="eyebrow">CALENDAR SYNC</p>
          <h2>订阅日历</h2>
        </div>
        <button onClick={() => void issue()} disabled={busy}>
          {busy ? "生成中…" : enabled ? "重新生成地址" : "生成订阅地址"}
        </button>
      </div>
      <p className="calendar-note">
        把学习计划（未来任务 + 考试日期）同步到手机/电脑日历。订阅地址带独立令牌，
        只能读取日历；重新生成会使旧地址立即失效。
      </p>
      {subscribeUrl && (
        <div className="calendar-url">
          <code>{subscribeUrl}</code>
          <button type="button" onClick={() => void copy()}>
            {copied ? "已复制" : "复制"}
          </button>
        </div>
      )}
      {enabled && !subscribeUrl && (
        <p className="calendar-active">已有生效的订阅地址（明文只在生成时显示一次）。</p>
      )}
      {error && <p className="calendar-error">{error}</p>}
    </section>
  );
}
