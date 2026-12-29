import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { UPLOAD_ORPHAN_GRACE_MS, getWorkspace, sweepOrphanUploads } from "../lib/workspace-store";
import { emptyWorkspace, retryWindowsRename } from "../lib/store/core";
import { WORKSPACE_SCHEMA_VERSION } from "../lib/workspace-types";

/**
 * Batch 0a 前置：orphan/reconciliation 两个 singleton 随 persistence core 迁移前，
 * 先锁住它们的可观察行为语义（single-flight 的可观察面 = 并发首读一致性 +
 * 清理恰好发生 + 重复触发无副作用），使迁移成为受保护的动作。
 * 不测 timer 实现细节。
 */
const temporaryDataDirectory = path.join(
  os.tmpdir(),
  `finale-store-core-${process.pid}-${randomUUID()}`,
);
const previousDataDirectory = process.env.FINALE_DATA_DIR;
process.env.FINALE_DATA_DIR = temporaryDataDirectory;

test("Windows 原子替换仅重试临时占用，持续失败有界且保留原始错误", async () => {
  let calls = 0;
  const busy = Object.assign(new Error("busy"), { code: "EPERM" });
  await retryWindowsRename(async () => {
    if (++calls < 3) throw busy;
  });
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(
    retryWindowsRename(async () => {
      calls++;
      throw busy;
    }),
    (error) => error === busy,
  );
  assert.equal(calls, 6);
  calls = 0;
  await assert.rejects(
    retryWindowsRename(async () => {
      calls++;
      throw new Error("other");
    }),
    /other/,
  );
  assert.equal(calls, 1);
});

test.after(async () => {
  if (previousDataDirectory === undefined) delete process.env.FINALE_DATA_DIR;
  else process.env.FINALE_DATA_DIR = previousDataDirectory;
  await rm(temporaryDataDirectory, { recursive: true, force: true });
});

test("并发首读共享同一次 reconciliation：全部解析为一致状态，孤儿文件被清理且无未处理拒绝", async () => {
  // 首次读取会触发 reconcileUploadDirectoryOnce；并发首读必须共享同一个
  // in-flight Promise（single-flight）。若出现两份状态/两次扫描，竞争 unlink
  // 会产生被吞掉的 ENOENT 与不一致风险——这里锁住可观察结果。
  const uploadsDir = path.join(temporaryDataDirectory, "uploads");
  await mkdir(uploadsDir, { recursive: true });
  await writeFile(
    path.join(temporaryDataDirectory, "workspace.json"),
    JSON.stringify(emptyWorkspace()),
  );
  const orphanName = `${randomUUID()}.pdf`;
  await writeFile(path.join(uploadsDir, orphanName), "%PDF-1.4 orphan");
  // 未过宽限期的文件不会被误删：写入一个“新”孤儿（mtime=now），reconcile 应保留它。
  const freshOrphan = `${randomUUID()}.pdf`;
  await writeFile(path.join(uploadsDir, freshOrphan), "%PDF-1.4 fresh");

  const mtime = new Date(Date.now() - UPLOAD_ORPHAN_GRACE_MS - 60_000);
  await import("node:fs/promises").then((fs) =>
    fs.utimes(path.join(uploadsDir, orphanName), mtime, mtime),
  );

  const reads = await Promise.allSettled(Array.from({ length: 8 }, () => getWorkspace()));
  assert.ok(
    reads.every((read) => read.status === "fulfilled"),
    "并发首读全部成功",
  );
  const first = reads[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof getWorkspace>>>;
  // 逻辑内容一致（并发读可能跨越 reconciliation 的写回时点，updatedAt 允许不同）。
  assert.ok(
    reads.every(
      (read) =>
        (read as PromiseFulfilledResult<typeof first.value>).value.version ===
          first.value.version &&
        (read as PromiseFulfilledResult<typeof first.value>).value.courses.length ===
          first.value.courses.length &&
        (read as PromiseFulfilledResult<typeof first.value>).value.materials.length ===
          first.value.materials.length,
    ),
    "并发首读解析为逻辑一致的状态",
  );
  const remaining = new Set(await readdir(uploadsDir));
  assert.equal(remaining.has(orphanName), false, "过宽限期孤儿被清理");
  assert.equal(remaining.has(freshOrphan), true, "宽限期内文件不误删（grace 语义保持）");
});

test("sweepOrphanUploads 显式调用幂等：干净目录返回 0，重复调用无副作用", async () => {
  const once = await sweepOrphanUploads();
  const twice = await sweepOrphanUploads();
  assert.equal(once, 0);
  assert.equal(twice, 0);
});

test("重复 getWorkspace 不会产生重复清扫副作用：状态稳定、无异常", async () => {
  for (let index = 0; index < 12; index += 1) {
    const workspace = await getWorkspace();
    assert.equal(workspace.version, WORKSPACE_SCHEMA_VERSION);
  }
  const workspace = await getWorkspace();
  assert.deepEqual(workspace.courses, []);
});
