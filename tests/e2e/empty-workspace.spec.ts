import AxeBuilder from "@axe-core/playwright";
import type { AxeResults } from "axe-core";
import { expect, test } from "@playwright/test";

/**
 * F7 · PART O：全新用户（0 课程/资料/任务/练习）旅程。
 * 前置：本 spec 按文件名先于 study-flow 运行，拿到同一个临时数据目录的
 * 初始空状态。断言：onboarding 清晰；所有新增功能端点在空数据下
 * 不报错、返回合法空态。
 */

function summarizeViolations(results: Pick<AxeResults, "violations">) {
  return results.violations.map((violation) => ({
    id: violation.id,
    nodes: violation.nodes.slice(0, 6).map((node) => ({
      target: node.target.join(" "),
      why: (node.failureSummary ?? "").replace(/\s+/g, " ").slice(-120),
    })),
  }));
}

test("空工作区：onboarding 清晰、可访问、所有端点返回合法空态", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "校内互助：审核后同校共享" })).toHaveCount(0);

  await expect(page.getByRole("heading", { name: "先创建你的第一门课程" })).toBeVisible({
    timeout: 30_000,
  });

  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(summarizeViolations(results), JSON.stringify(summarizeViolations(results))).toEqual([]);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.getByRole("button", { name: /创建第一门课程/ })).toBeInViewport();
  await expect(page.getByRole("button", { name: "从 JSON 恢复" })).toBeVisible();
  const dark = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(summarizeViolations(dark)).toEqual([]);

  // 确定性端点：空数据不报错。
  const reminders = await page.request.get("/api/reminders");
  expect(reminders.status()).toBe(200);
  expect((await reminders.json()).reminders).toEqual([]);

  const risks = await page.request.get("/api/risks");
  expect(risks.status()).toBe(200);
  expect((await risks.json()).risks).toEqual([]);

  const profile = await page.request.get("/api/profile/learning");
  expect(profile.status()).toBe(200);
  const profileBody = (await profile.json()) as {
    profile: unknown;
    derived: { strengths: unknown[] };
  };
  expect(profileBody.profile).toBeNull();
  expect(profileBody.derived.strengths).toEqual([]);

  // 日历：无 token 时订阅被拒绝（401），状态端点如实报告未启用。
  const calendarStatus = await page.request.get("/api/calendar/token");
  expect(calendarStatus.status()).toBe(200);
  expect((await calendarStatus.json()).enabled).toBe(false);
  const ics = await page.request.get("/api/calendar.ics?token=anything");
  expect(ics.status()).toBe(401);

  // cron 端点在未配置 secret 时明确拒绝（不匿名触发邮件）。
  const cron = await page.request.post("/api/cron/digest");
  expect([503, 401]).toContain(cron.status());
});
