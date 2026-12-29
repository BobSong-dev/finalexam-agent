import AxeBuilder from "@axe-core/playwright";
import type { AxeResults } from "axe-core";
import { expect, test, type Page } from "@playwright/test";

/**
 * 主链路：建课 → 上传 → 真实（mock provider）分析 → 综合 → 练习会话 → 计划。
 * 这些断言只依赖用户看得见的界面文字，不读取内部状态。
 */
/** 断言失败时给出「哪个元素、为什么」的摘要，而不是一长串 axe 原始对象。 */
function summarizeViolations(results: Pick<AxeResults, "violations">) {
  return results.violations.map((violation) => ({
    id: violation.id,
    nodes: violation.nodes.slice(0, 6).map((node) => ({
      target: node.target.join(" "),
      why: (node.failureSummary ?? "").replace(/\s+/g, " ").slice(-120),
    })),
  }));
}

/** 与其他集成测试一致的远期考试日期：真实日期推移不会让课程「已考完」而劣化断言。 */
const E2E_EXAM_DATE = "2099-12-30";

async function createCourse(page: Page, code: string) {
  await page
    .getByRole("button", { name: /创建第一门课程|＋ 新增课程/ })
    .first()
    .click();
  await page.getByLabel("课程名称").fill("E2E 高等数学");
  await page.getByLabel("课程代码").fill(code);
  await page.getByLabel("任课教师").fill("端到端老师");
  await page.getByLabel("学期").fill("2026 秋");
  await page.getByLabel("考试日期").fill(E2E_EXAM_DATE);
  await page.getByRole("button", { name: /创建课程并开始上传资料|保存课程修改/ }).click();
  await expect(page.getByText("现在可以上传资料")).toBeVisible({ timeout: 20_000 });
}

async function prepareCourse(page: Page) {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "先创建你的第一门课程" })).toBeVisible();

  await createCourse(page, `E2E-${Date.now().toString().slice(-6)}`);
  await expect(page.getByRole("button", { name: /请先分析资料/ })).toBeDisabled();

  // 上传一份资料并触发生成分析。
  const uploadInput = page.getByTestId("material-file-input");
  await uploadInput.setInputFiles({
    name: "e2e-期末卷.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n% e2e fixture\n"),
  });
  await expect(page.getByText("e2e-期末卷.pdf").first()).toBeVisible();
  const upload = page.waitForResponse("**/api/materials");
  const analysis = page.waitForResponse("**/api/materials/*/analyze");
  await page.getByTestId("start-ai-analysis").click();
  expect((await upload).status()).toBe(201);
  expect((await analysis).status()).toBe(202);

  // 分析完成后考点出现在资料分析页。
  await expect(
    page
      .locator(".status")
      .filter({ hasText: /^(已分析|失败|需确认)$/ })
      .first(),
  ).toHaveText("已分析", { timeout: 30_000 });
  await expect(page.getByText("极限的计算").first()).toBeVisible();

  await expect(page.locator(".mastery-details").first()).toContainText("尚无练习数据");
  // 课程综合。
  await page.getByRole("button", { name: /综合 1 份资料/ }).click();
  await expect(page.getByRole("heading", { name: "已生成课程级复习依据" })).toBeVisible({
    timeout: 30_000,
  });
}

test.describe.configure({ mode: "serial" });

test("完整复习链路：上传 → 分析 → 综合 → 练习 → 计划", async ({ page }) => {
  await prepareCourse(page);

  await expect(page.getByText(/单份资料综合/)).toBeVisible();
  await expect(page.locator(".trend.高频")).toHaveCount(0);
  // 练习：抽题 → 作答 → 提交 → 得分与掌握度更新。
  await page.getByRole("button", { name: "练习测验：带着依据练习" }).click();
  await page.getByRole("button", { name: "开始练习" }).click();
  await expect(page.getByText(/本次练习 · 预计/)).toBeVisible({ timeout: 20_000 });
  await expect(page.locator(".question")).toHaveCount(3);
  await expect(page.locator(".question .katex .mfrac").first()).toBeVisible();
  for (const [prompt, answer] of [
    ["求极限前应先识别什么", "表达式结构"],
    ["极限题先识别表达式的什么", "结构"],
    ["切线斜率等于", "导数"],
  ]) {
    await page.locator(".question").filter({ hasText: prompt }).locator("textarea").fill(answer);
  }
  await expect(page.getByRole("progressbar", { name: "答题进度" })).toHaveAttribute("value", "3");
  await page.locator(".practice-course-selector [aria-pressed=true]").click();
  await expect(page.locator(".question")).toHaveCount(3);
  await page.reload();
  await expect(page.getByRole("progressbar", { name: "答题进度" })).toHaveAttribute("value", "3");
  await page.getByRole("button", { name: /^提交/ }).click();
  await expect(page.getByText(/练习结果已保存/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("回答正确", { exact: true })).toHaveCount(3);
  await expect(page.locator(".feedback .katex").first()).toBeVisible();

  const limits = page.locator(".mastery-details").filter({ hasText: "极限的计算" });
  await expect(limits).toContainText("证据不足");
  await expect(limits).toContainText("已判分 2 题 · 正确率 100%");
  await expect(limits).toContainText("首次记录 60%");
  // 掌握度只由练习结果驱动：全部答对时，第一次练习记为 60%。
  await page.getByRole("button", { name: "总览：今天的复习重点" }).click();
  const masteryRow = page.locator(".mastery-row").first();
  await expect(masteryRow).toContainText("60%");
  const summary = page.locator(".mastery-card .mastery-details");
  await summary.locator("summary").click();
  await expect(summary.getByText(/按 2 个已练知识点的掌握度取平均/)).toBeVisible();

  // 回归：总览页的任务开关要能完成、也能再次点击撤销完成（completed 参数曾被吞掉）。
  const lead = page.locator(".today-lead");
  await expect(lead).toContainText("极限的计算");
  await expect(page.locator(".today-time")).toContainText("今日可用");
  await lead.getByRole("button", { name: "标记完成" }).click();
  const overviewCheck = page.locator(".task-row .check").first();
  await expect(overviewCheck).toHaveAttribute("aria-pressed", "true");
  await overviewCheck.click();
  await expect(lead.getByRole("button", { name: "标记完成" })).toBeVisible();
  await expect(overviewCheck).toHaveCount(0);

  // 计划页展示任务与容量。
  await page.getByRole("button", { name: "学习计划：可完成的复习节奏" }).click();
  await expect(page.getByText("每日可用时间")).toBeVisible();
  await expect(page.locator(".plan-task").first()).toBeVisible();

  const taskEvidence = page.locator(".plan-task .mastery-details").first();
  await taskEvidence.locator("summary").click();
  await expect(taskEvidence.getByText(/复习日期/)).toBeVisible();
  // 浅路由：切换页签不触发整页导航，URL 与标题同步更新。
  await expect(page).toHaveURL(/view=practice|view=plan/);
  await expect(page).toHaveTitle(/期末星图/);
});

test("键盘可达且关键页面通过自动可访问性检查", async ({ page }) => {
  // 复用上一个用例建立的工作区（同一个数据目录），因此这里已有课程。
  await page.goto("/");
  await expect(page.locator(".nav-item").first()).toBeVisible();
  // 等布局稳定（字体载入、首屏动画结束）后再做可访问性检查。
  await page.waitForTimeout(300);

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .disableRules([])
    .analyze();
  expect(summarizeViolations(results), JSON.stringify(summarizeViolations(results))).toEqual([]);

  await page.setViewportSize({ width: 960, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(960);
  await expect(page.locator(".sidebar")).toBeVisible();

  // 侧栏导航可以用键盘访问。
  await page.getByRole("button", { name: "资料分析：从资料提取考点" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "从资料里找到真正重要的内容" })).toBeVisible();

  const analysisResults = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa"])
    .disableRules([])
    .analyze();
  expect(
    summarizeViolations(analysisResults),
    JSON.stringify(summarizeViolations(analysisResults)),
  ).toEqual([]);

  // 回归：课程保存失败（必填缺失被服务端拒绝）时必须保留表单与草稿，不能自动关闭。
  await page.getByRole("button", { name: /＋ 新增课程/ }).click();
  await page.getByRole("button", { name: /创建课程并开始上传资料/ }).click();
  await expect(page.getByText(/课程未能保存/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("heading", { name: "纳入一门新课程" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "纳入一门新课程" })).toBeHidden();
});

test("CSP 使用逐请求 nonce 且脚本策略不再允许 unsafe-inline", async ({ page }) => {
  const response = await page.goto("/");
  const csp = response?.headers()["content-security-policy"] ?? "";
  expect(csp).toContain("script-src");
  expect(csp).toContain("'strict-dynamic'");
  const nonce = /'nonce-([0-9a-f]+)'/.exec(csp)?.[1];
  expect(nonce, csp).toMatch(/^[0-9a-f]{32}$/);
  expect(csp).not.toMatch(/script-src[^;]*'unsafe-inline'/);

  // 页面自身的脚本标签带上了同一个 nonce。
  const scriptNonces = await page
    .locator("script[nonce]")
    // 浏览器会把 nonce 内容属性清空以防外泄，必须读 IDL 属性。
    .evaluateAll((nodes) => nodes.map((node) => node.nonce));
  expect(scriptNonces.length).toBeGreaterThan(0);
  expect(new Set(scriptNonces)).toEqual(new Set([nonce]));

  // 注：这里不校验浏览器是否真的拦下违规脚本——Playwright 自带的 Chromium 在
  // 本环境下不执行 CSP（已验证：带 nonce 的脚本与 eval 都会运行）。断言的是我们自己
  // 下发的策略契约：nonce 存在、strict-dynamic 生效、脚本策略不再包含 unsafe-inline。

  // 两次请求使用不同的 nonce。
  const second = await page.request.get("/");
  const secondCsp = second.headers()["content-security-policy"] ?? "";
  expect(/'nonce-([0-9a-f]+)'/.exec(secondCsp)?.[1]).not.toBe(nonce);
});

test("F4-F6 闭环：Tutor 带证据问答 → 提醒 → 日历订阅 → 学习画像", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".nav-item").first()).toBeVisible();

  // 资料分析页：展开考点卡片里的 Tutor，用快捷提问触发一轮对话。
  await page.getByRole("button", { name: "资料分析：从资料提取考点" }).click();
  const tutorTrigger = page.locator(".tutor-trigger").first();
  await expect(tutorTrigger).toBeVisible({ timeout: 20_000 });
  await tutorTrigger.click();
  const panel = page.locator(".tutor-panel").first();
  await expect(panel).toBeVisible();
  await page.evaluate(() =>
    sessionStorage.setItem("finale-agent.openai-api-key", "session-local-e2e"),
  );
  const sent = page.waitForRequest((r) => r.method() === "POST" && r.url().includes("/api/tutor/"));
  await panel.locator(".tutor-quick button").first().click();
  expect((await sent).headers()["x-openai-api-key"]).toBe("session-local-e2e");
  await page.evaluate(() => sessionStorage.removeItem("finale-agent.openai-api-key"));
  await expect(panel.locator(".tutor-message.assistant").first()).toContainText("识别结构", {
    timeout: 30_000,
  });

  // 总览：学习画像卡片（确定性信号兜底）与今日提醒条（有今日任务 → TASKS_TODAY）。
  await page.getByRole("button", { name: "总览：今天的复习重点" }).click();
  await expect(page.getByRole("heading", { name: "学习画像" })).toBeVisible();
  const reminder = page.locator(".reminder-item").first();
  await expect(reminder).toBeVisible({ timeout: 20_000 });
  await expect(reminder).toContainText("任务");
  // 忽略后提醒从视图消失（写 reminderState）。
  await reminder.locator(".reminder-dismiss").click();
  await expect(page.locator(".reminder-item")).toHaveCount(0);

  // 计划页：订阅日历（生成 token → 展示订阅地址）。
  await page.getByRole("button", { name: "学习计划：可完成的复习节奏" }).click();
  await expect(page.getByRole("heading", { name: "订阅日历" })).toBeVisible();
  await page.getByRole("button", { name: /生成订阅地址/ }).click();
  await expect(page.locator(".calendar-url code")).toContainText("/api/calendar.ics?token=", {
    timeout: 20_000,
  });
  // 订阅地址真的能取回 ICS（token 只读授权）。
  const tokenHref = await page.locator(".calendar-url code").textContent();
  const ics = await page.request.get(tokenHref!.trim());
  expect(ics.status()).toBe(200);
  expect(ics.headers()["content-type"]).toContain("text/calendar");
  expect(await ics.text()).toContain("BEGIN:VCALENDAR");

  // 总览页（含新组件）可访问性回归。
  await page.getByRole("button", { name: "总览：今天的复习重点" }).click();
  await page.waitForTimeout(300);
  const results = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).analyze();
  expect(summarizeViolations(results), JSON.stringify(summarizeViolations(results))).toEqual([]);
});

test("窄屏下练习入口可直接操作，计划支持逐日和整周查看", async ({ page }) => {
  const initial = await page.request.get("/api/workspace");
  if (!(await initial.json()).courses.length) await prepareCourse(page);
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/");
  const fit = async () =>
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      320,
    );
  await page.getByRole("button", { name: /^资料分析：/ }).click();
  await expect(page.locator(".analysis-layout")).toBeVisible();
  await fit();
  await page.getByRole("button", { name: /^练习测验：/ }).click();
  const start = page.getByRole("button", { name: "开始练习", exact: true });
  await expect(start).toBeInViewport({ ratio: 1 });
  expect((await start.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await fit();
  await page.getByRole("button", { name: /^学习计划：/ }).click();
  const days = page.getByRole("group", { name: "切换计划日期" }).getByRole("button");
  await expect(days).toHaveCount(7);
  await expect(days.first()).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".plan-task").first()).toBeInViewport();
  await days.nth(1).click();
  await expect(days.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator(".day-column")).toHaveCount(1);
  await page.getByRole("button", { name: "查看整周" }).click();
  await expect(page.locator(".day-column")).toHaveCount(7);
  await fit();
  await page.getByRole("button", { name: "只看今天" }).click();
  await expect(days.first()).toHaveAttribute("aria-pressed", "true");
});

test("深色主题的主视图满足文字对比度要求", async ({ page }) => {
  const initial = await page.request.get("/api/workspace");
  if (!(await initial.json()).courses.length) await prepareCourse(page);
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  for (const [view, selector] of [
    ["总览", ".today-time"],
    ["资料分析", ".analysis-layout"],
    ["练习测验", ".practice-start"],
    ["学习计划", ".week-picker"],
  ] as const) {
    await page.getByRole("button", { name: new RegExp("^" + view + "：") }).click();
    await expect(page.locator(selector)).toBeVisible();
    const results = await new AxeBuilder({ page }).withRules(["color-contrast"]).analyze();
    expect(summarizeViolations(results), view).toEqual([]);
  }
});

test("移动端总览 → 直接开始首选知识点的专项练习", async ({ page }) => {
  const initial = await page.request.get("/api/workspace");
  if (!(await initial.json()).courses.length) await prepareCourse(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const lead = page.locator(".today-lead");
  await expect(lead).toContainText("极限的计算");
  const start = lead.getByRole("button", { name: "开始专项练习" });
  await expect(start).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".today-signals")).toContainText("到期复习");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
  }
  const session = page.waitForResponse("**/api/practice/sessions");
  await start.click();
  const response = await session;
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({ knowledgeKey: "极限的计算" });
  await expect(page).toHaveURL(/view=practice/);
  await expect(page.locator(".question-top b")).toHaveText(["极限的计算", "极限的计算"]);
});

test("计划任务 → 专项练习 → 提交后自动完成来源任务", async ({ page }) => {
  // 全套运行时复用主链路的课程，单独筛选本用例时也能从空工作区启动。
  const initial = await page.request.get("/api/workspace");
  expect(initial.status()).toBe(200);
  if (!(await initial.json()).courses.length) await prepareCourse(page);
  await page.goto("/?view=plan");
  await page.getByRole("button", { name: /重新生成计划/ }).click();
  await expect(page.getByText(/本计划由 AI 依据/)).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "查看整周" }).click();
  const source = page.locator(".plan-task").filter({ hasText: "极限的计算" });
  const other = page.locator(".plan-task").filter({ hasText: "导数的应用" });
  await expect(source).toContainText("标记完成");
  await expect(other).toContainText("标记完成");

  const session = page.waitForResponse("**/api/practice/sessions");
  await source.getByRole("button", { name: "去练习" }).click();
  const response = await session;
  expect(response.status()).toBe(201);
  expect(await response.json()).toMatchObject({ knowledgeKey: "极限的计算", intent: "practice" });
  await expect(page).toHaveURL(/view=practice/);
  await expect(page.locator(".question-top b")).toHaveText(["极限的计算", "极限的计算"]);
  const before = await page.request.get("/api/workspace");
  expect((await before.json()).tasks).toMatchObject([
    { knowledge: "极限的计算", status: "待完成" },
    { knowledge: "导数的应用", status: "待完成" },
  ]);
  await page.getByLabel("求极限前应先识别什么？").fill("表达式结构");
  await page.getByLabel("极限题先识别表达式的什么？").fill("结构");
  await page.getByRole("button", { name: /^提交/ }).click();
  await expect(page.getByText("回答正确", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "学习计划：可完成的复习节奏" }).click();
  await page.getByRole("button", { name: "查看整周" }).click();
  await expect(source).toContainText("撤销完成");
  await page.reload();
  await page.getByRole("button", { name: "查看整周" }).click();
  await expect(source).toContainText("撤销完成");
  await expect(other).toContainText("标记完成");
});

test("综合后追加试卷截图，恢复两份资料的考点并验证格式和页数", async ({ page }) => {
  const initial = await page.request.get("/api/workspace");
  if (!(await initial.json()).courses.length) await prepareCourse(page);
  await page.goto("/");
  await page.getByRole("button", { name: /^资料分析：/ }).click();
  await page.getByTestId("material-file-input").setInputFiles({
    name: "新增试卷.PNG",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    ),
  });
  await expect(page.locator(".selected-file-icon")).toHaveText("PNG");
  await page.getByTestId("start-ai-analysis").click();
  const card = page.locator(".material-card").filter({ hasText: "新增试卷.PNG" });
  await expect(card.locator(".status")).toHaveText("已分析", { timeout: 30000 });
  await expect(card.locator(".file-icon")).toHaveText("PNG");
  await expect(card.locator("p")).toContainText("1 页");
  await expect(page.locator(".insight-title")).toHaveCount(4);
  await expect(page.locator(".trend.高频")).toHaveCount(0);
  await card.getByRole("button", { name: "完整分析" }).click();
  await expect(page.locator(".analysis-detail .modal-intro")).toContainText("试卷 · 1 页");
});
