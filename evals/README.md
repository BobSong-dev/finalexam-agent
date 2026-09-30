# AI Evaluation Harness（F5 · Part B）

防止 prompt/model 改动造成质量回退的最小评测系统。评价**契约与行为**
（schema validity、grade accuracy、grounding、注入/泄漏防护），
不做文案逐字 snapshot，不做复杂平台。

## 运行

```bash
npm run eval:ai                        # mock/contract 模式（默认；零网络，CI 可用）
FINALE_EVAL_LIVE=1 npm run eval:ai     # live 模式（真实模型，需 OPENAI_API_KEY）
FINALE_EVAL_LIVE=1 npm run eval:ai:baseline   # live 运行并把指标写入 evals/baselines/
npm run eval:ai:compare [--baseline f]        # 新运行一次并与最新（或指定）baseline 对比
```

baseline 文件只含结构化指标（timestamp / model / promptVersions / 各能力
通过率 / usage），不含 API key、workspace 数据或任何 prompt 输入；mock
模式会拒绝写 baseline（避免虚假基线）。

- **mock（默认）**：用 fixture 里的固定模型输出打桩 fetch，跑真实流水线
  （prompt 组装 → 严格 JSON schema → deterministic 校验 → 折算）。失败
  退出码 1，可作为 CI 契约门禁；`npm test` 不依赖它。
- **live**：同样的断言换成真实模型输出，输出报告（cases/passed/failed、
  schema pass rate、grounding pass rate、grading accuracy、usage、
  promptVersion + model）。退出码恒 0——live 失败不是普通测试失败，
  是给开发者做 v1 vs v2 对比的依据。

## 覆盖能力（v1）

| 能力             | promptVersion       | 用例文件                                                                                                        |
| ---------------- | ------------------- | --------------------------------------------------------------------------------------------------------------- |
| Practice Grading | practice-grading-v1 | fixtures/grading-cases.ts（7 例：全对/半对/全错/占位符/空答案/关键词-逻辑错/注入答案）                          |
| Tutor            | tutor-v1            | fixtures/tutor-cases.ts（8 例：充分 evidence/资料不足/重复错误/低掌握/高掌握/注入 evidence/注入消息/无 source） |
| Risk Advice      | risk-advice-v2      | fixtures/risk-advice-cases.ts（3 例：常规/注入课程名/INFO-only）                                                |

deterministic 引擎（Risk Engine、Action Candidate、Learning Signals）
不需要 LLM eval，由 `npm test` 覆盖。

## 数据来源

全部为人工构造、脱敏的小型 fixture（基于真实问题模式抽象，
不含真实个人数据，不含整份 workspace）。

## 结构

```
evals/
  run.ts                    # harness：runEvalSuite / resolveEvalMode（可被测试导入）
  fixtures/
    grading-cases.ts
    tutor-cases.ts
    risk-advice-cases.ts
scripts/run-ai-evals.ts     # CLI 包装
tests/ai-evals.test.ts      # contract 测试（fixture 形状 + mock runner + 报告字段）
```
