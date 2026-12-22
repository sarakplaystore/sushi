import { NextRequest, NextResponse } from "next/server";
import type { ConnectionCredentials } from "@/types/connection";
import { runSshCommand } from "@/lib/server/ssh-pool";
import { getCorsHeaders, verifyRequestAccess } from "@/lib/server/security";
import { buildHostTaskStopScript, buildHostTasksScript, parseHostTaskStopOutput, parseHostTasksOutput } from "@/lib/server/host-tasks";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: getCorsHeaders(req.headers.get("origin")),
  });
}

/**
 * Lists the processes running on the SSH host, or — with `{"action": "stop",
 * "pid": N, "name": "…"}` — terminates one task: the PID is re-checked against
 * a fresh listing first (so a reused/stale PID cannot be killed by mistake),
 * protected core system tasks are refused outright, then the task and its
 * children get SIGTERM, and SIGKILL after a grace period.
 */
export async function POST(req: NextRequest) {
  const cors = getCorsHeaders(req.headers.get("origin"));
  const auth = await verifyRequestAccess(req.headers);
  if (!auth.ok) {
    return NextResponse.json(
      { ok: false, error: auth.error },
      { status: 401, headers: cors }
    );
  }

  let body: { credentials?: ConnectionCredentials; action?: string; pid?: number; name?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON payload." },
      { status: 400, headers: cors }
    );
  }

  const creds = body.credentials;
  if (!creds?.host || !creds?.username) {
    return NextResponse.json(
      { ok: false, error: "SSH host and username are required." },
      { status: 400, headers: cors }
    );
  }

  const stopPid = body.action === "stop" ? body.pid : undefined;
  if (body.action === "stop" && (!Number.isInteger(stopPid) || (stopPid as number) < 2)) {
    return NextResponse.json(
      { ok: false, error: "A task PID of 2 or more is required to stop a task." },
      { status: 400, headers: cors }
    );
  }

  try {
    if (stopPid !== undefined) {
      const pid = stopPid as number;
      // Re-list first: the dialog's rows may be stale, and a recycled PID must
      // never be signalled just because the same number came back.
      const { output: listing } = await runSshCommand(creds, {
        script: buildHostTasksScript(),
        timeoutMs: 15000,
        maxWaitMs: 12000,
      });
      const current = parseHostTasksOutput(listing).find((task) => task.pid === pid);
      if (!current) {
        return NextResponse.json(
          { ok: false, error: "That task is no longer running; nothing was stopped.", pid },
          { status: 409, headers: cors }
        );
      }
      if (typeof body.name === "string" && body.name && body.name !== current.name) {
        return NextResponse.json(
          { ok: false, error: `PID ${pid} now belongs to ${current.name}, not ${body.name}; nothing was stopped. Refresh the list.`, pid },
          { status: 409, headers: cors }
        );
      }
      // Strict protection, judged on the fresh listing (never the client's
      // possibly stale row): core system tasks are refused here outright, so
      // no stale page or direct API call can talk Sushi into killing sshd,
      // systemd, the container runtime, or the login session.
      if (current.critical) {
        const reason =
          current.criticalReason ||
          "Terminating it can destabilise or bring down the whole host.";
        return NextResponse.json(
          {
            ok: false,
            error: `Refused: ${current.name} (PID ${pid}) is a protected system task. ${reason} Running tasks will not terminate it; use its service manager deliberately (for example: sudo systemctl stop …) if you really mean to stop it.`,
            pid,
          },
          { status: 403, headers: cors }
        );
      }
      const { output } = await runSshCommand(creds, {
        script: buildHostTaskStopScript(pid),
        timeoutMs: 25000,
        maxWaitMs: 22000,
      });
      const result = parseHostTaskStopOutput(output, pid);
      if (result.ok) {
        return NextResponse.json(
          { ok: true, pid, signalled: result.signalled, left: result.left },
          { headers: { ...cors, "Cache-Control": "private, no-store" } }
        );
      }
      const problems: Record<string, [number, string]> = {
        refused: [403, "Sushi will not stop that process: it is part of the session itself."],
        "not-running": [409, "That task is no longer running; nothing was stopped."],
        failed: [502, "Could not stop that task. The host account may not have permission to signal it (try root / sudo)."],
      };
      const [status, error] = problems[result.reason] || problems.failed;
      return NextResponse.json({ ok: false, error, pid }, { status, headers: cors });
    }

    const { output } = await runSshCommand(creds, {
      script: buildHostTasksScript(),
      timeoutMs: 15000,
      maxWaitMs: 12000,
    });
    return NextResponse.json(
      { ok: true, tasks: parseHostTasksOutput(output) },
      { headers: { ...cors, "Cache-Control": "private, no-store" } }
    );
  } catch (err) {
    return NextResponse.json(
      {
        ok: false,
        error: err instanceof Error ? err.message : "Could not list the tasks on the host.",
      },
      { status: 502, headers: cors }
    );
  }
}
