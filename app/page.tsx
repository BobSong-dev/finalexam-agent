import HomeClient from "./home-client";
import { getServerAiStatus } from "@/lib/ai-analysis";
import { getCurrentWorkspace } from "@/lib/store/scheduling";
import { workspaceToday } from "@/lib/store/core";
import { toPublicWorkspace } from "@/lib/workspace-store";
import type { PublicWorkspaceState } from "@/lib/workspace-types";
import { viewFromQuery } from "./ui-types";
import { communityEnabled } from "@/lib/config";

export const dynamic = "force-dynamic";

export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ view?: string | string[]; course?: string | string[] }>;
}) {
  let initialWorkspace: PublicWorkspaceState | null = null;
  let initialToday = new Date().toISOString().slice(0, 10);
  let initialWorkspaceError = "";
  const params = await searchParams;

  try {
    const state = await getCurrentWorkspace();
    initialWorkspace = toPublicWorkspace(state);
    initialToday = workspaceToday(state);
  } catch (error) {
    console.error("Unable to render the initial workspace", error);
    initialWorkspaceError = "无法读取本地学习工作区，请检查数据目录是否可用。";
  }

  const courseParam = Array.isArray(params.course) ? params.course[0] : params.course;

  return (
    <HomeClient
      initialWorkspace={initialWorkspace}
      initialWorkspaceError={initialWorkspaceError}
      initialToday={initialToday}
      initialAiStatus={getServerAiStatus()}
      initialView={viewFromQuery(params.view)}
      initialCourseId={courseParam ?? ""}
      communityEnabled={communityEnabled()}
    />
  );
}
