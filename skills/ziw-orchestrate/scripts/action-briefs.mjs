import { fileURLToPath } from "node:url";
import { mergePrLists } from "./tick-plan.mjs";
import { actionInstructions } from "./action-instructions.mjs";

const array = (value) => (value == null ? [] : [value].flat());
const quote = (value) =>
  /^[A-Za-z0-9_./:=+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
const required = (value, label) => {
  if (typeof value !== "string" || !value.trim())
    throw new Error(`${label} is required to brief the worker`);
  return value;
};
function record(command, args, { repo, stateFile }) {
  const argv = [
    "node",
    fileURLToPath(new URL("./planner-state.mjs", import.meta.url)),
    command,
    "--repo",
    repo,
    "--state",
    required(stateFile, "stateFile"),
    ...args,
  ];
  return { argv, command: argv.map(quote).join(" ") };
}
export function enrichActions(plan, { snapshot, state, config, stateFile = config.stateFile }) {
  const issues = [
    ...array(snapshot.linear?.issues),
    ...array(snapshot.linear?.activeIssues),
    ...array(snapshot.linear?.issueMetadata),
    ...array(state.tickets ?? state.linearIssues),
    ...array(state.startableTickets),
  ];
  // Briefs use the same live-first PR record as planning.
  const prs = mergePrLists(snapshot.prs, state.pullRequests);
  const issueFor = (ref) =>
    issues.find((issue) => issue.issueKey === ref || issue.issueUuid === ref);
  const issueRef = (record) => record.issueKey ?? record.issueUuid;
  const linked = (record, issue) =>
    [record, ...array(record.linkedIssues)].some((reference) =>
      ["issueKey", "issueUuid"].some((name) => issue[name] && reference[name] === issue[name]),
    );
  const options = { repo: plan.repo, stateFile };
  const observationRecord = (observation) => ({
    ...record("record", ["-"], options),
    stdin: JSON.stringify(observation),
  });
  return {
    ...plan,
    actions: plan.actions.map((action) => {
      const instruction = actionInstructions[action.kind];
      if (!instruction) throw new Error(`No execution instruction for ${action.kind}`);
      const targetState =
        action.targetState ??
        {
          "request-review": config.inReviewState ?? "In Review",
          "route-fix": config.changesRequestedState ?? "Changes Requested",
          "route-review-fix": config.changesRequestedState ?? "Changes Requested",
          "route-human-merge": config.readyToMergeState ?? "Ready to Merge",
        }[action.kind];
      action = { ...action, instruction, ...(targetState ? { targetState } : {}) };
      if (["request-hosted-review", "resolve-hosted-review-mode"].includes(action.kind)) {
        const pr = prs.find((entry) => `pr:${entry.number}` === action.target);
        const evidence =
          action.kind === "request-hosted-review"
            ? {
                hostedReviewPending: true,
                hostedReviewDiffFingerprint:
                  pr.reviewDiffFingerprint ??
                  state.reviewDiffByPr?.[pr.number] ??
                  `head:${pr.headSha}`,
              }
            : { autoReviewMode: "<enabled|disabled>" };
        return {
          ...action,
          record: observationRecord({ hostedReviewByPr: { [pr.number]: evidence } }),
        };
      }
      if (action.kind === "prepare-ticket") {
        const issue = issueFor(action.target.slice("ticket:".length));
        const key = required(issue?.issueKey ?? issue?.issueUuid, `${action.target} issue`);
        const gaps = [...array(action.missingSections), ...array(action.startableBlockers)];
        return {
          ...action,
          skill: "ziw-triage",
          issueKey: issue.issueKey,
          ticketUrl: issue.url,
          brief: `Use ziw-triage on ${issue.url ?? key}. Scope is this ticket only. Planner gaps: ${gaps.join("; ") || "incomplete preparation evidence"}. Report outcome, reason and confirmed updatedAt.`,
          record: record(
            "preparation",
            [
              "--issue",
              key,
              "--outcome",
              "<outcome>",
              "--reason",
              "<reason>",
              "--updated-at",
              "<updatedAt>",
            ],
            options,
          ),
        };
      }
      if (action.kind === "reconcile-merged-pr") {
        const pr = prs.find((entry) => `pr:${entry.number}` === action.target);
        const issue = issueFor(action.issueRef);
        return {
          ...action,
          prNumber: pr.number,
          prUrl: pr.url,
          ticketUrl: issue?.url,
          record: record(
            "merge-result",
            [
              "--pr",
              String(pr.number),
              "--issue",
              required(issue?.issueKey ?? issue?.issueUuid, "merge issue"),
              "--head",
              action.headSha,
              "--merge-commit",
              action.mergeCommitSha,
              "--check",
              "<passed|failed>",
              "--tracker-updated-at",
              "<updatedAt-on-success>",
            ],
            options,
          ),
        };
      }
      if (
        ["route-human-merge", "arm-auto-merge", "record-closed-pr", "record-pr-state"].includes(
          action.kind,
        )
      ) {
        const pr = prs.find((entry) => `pr:${entry.number}` === action.target);
        const linkedIssues = [
          ...new Map(
            issues
              .filter((issue) => linked(pr, issue))
              .map((issue) => [
                issueRef(issue),
                {
                  ...(issue.issueKey ? { issueKey: issue.issueKey } : {}),
                  ...(issue.issueUuid ? { issueUuid: issue.issueUuid } : {}),
                },
              ]),
          ).values(),
        ];
        return {
          ...action,
          record: observationRecord({
            pullRequests: [
              {
                number: pr.number,
                linkedIssues,
                ...(action.kind === "record-pr-state"
                  ? { state: "open", open: true, closed: false, merged: false, headSha: pr.headSha }
                  : {}),
                ...(action.kind === "record-closed-pr"
                  ? {
                      state: "closed",
                      open: false,
                      merged: false,
                      headSha: pr.headSha,
                      closedResult: action.closedResult,
                    }
                  : {}),
              },
            ],
          }),
        };
      }
      if (action.kind === "dispatch") {
        const reference = action.target.slice("ticket:".length);
        const issue = issueFor(reference);
        const key = required(issue?.issueKey, `${action.target} issueKey`);
        const title = required(issue.title, `${key} title`);
        const ticketUrl = required(issue.url, `${key} URL`);
        const known = [
          ...array(state.dispatches),
          ...array(state.worktrees),
          ...array(snapshot.worktrees),
          ...prs,
        ].find(
          (record) =>
            (record.branch || record.headRefName) &&
            (linked(record, issue) ||
              (!record.issueKey &&
                new RegExp(`(?:^|[^a-z0-9])${key}(?:[^a-z0-9]|$)`, "i").test(
                  record.branch ?? record.headRefName ?? "",
                ))),
        );
        const prefix = config.branchPrefix?.replace(/\/+$/, "");
        const slug = title
          .toLowerCase()
          .normalize("NFKD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 40)
          .replace(/-$/, "");
        const branch =
          known?.branch ??
          known?.headRefName ??
          `${required(prefix, "branchPrefix")}/${key.toLowerCase()}-${required(slug, `${key} title slug`)}`;
        const scope = state.scopeIssues ?? snapshot.linear?.candidateIssues ?? issues;
        const outOfScope = [
          ...new Set(
            scope
              .map((ref) => issueFor(issueRef(ref))?.issueKey ?? ref.issueKey)
              .filter((other) => other && other !== key),
          ),
        ];
        // The planner selected this ticket for this footprint; the recorder rejects new workers without one.
        const footprint = [...new Set(array(action.footprint))];
        if (footprint.length === 0)
          throw new Error(`${action.target} has no footprint to record the worker with`);
        const brief = `Use ziw-implement on ${ticketUrl}. Branch ${branch}.\nScope: ${title}. Out of scope: ${outOfScope.join(", ") || "none"}. Report the PR URL and head when done.`;
        return {
          ...action,
          issueKey: key,
          ticketUrl,
          title,
          footprint,
          outOfScope,
          branch,
          brief,
          record: record(
            "worker",
            [
              "--issue",
              key,
              "--branch",
              branch,
              ...footprint.flatMap((file) => ["--footprint", file]),
              "--session",
              "<sessionId>",
              "--receipt",
              "<receiptId>",
              "--run",
              "<runId>",
              "--status",
              "running",
            ],
            options,
          ),
        };
      }
      if (
        action.kind === "record-review-response" ||
        (action.kind === "route-fix" && action.respondsToReview)
      ) {
        const number = Number(action.target.slice(3));
        const pr = prs.find((candidate) => candidate.number === number);
        const headSha = required(pr?.headSha, `${action.target} headSha`);
        const fingerprint = required(
          action.reviewDiffFingerprint,
          `${action.target} reviewDiffFingerprint`,
        );
        if (action.kind === "record-review-response")
          required(action.reviewedHeadSha, `${action.target} saved review head`);
        const review = state.reviewEvidenceByPr?.[number] ?? {};
        // Names the review being answered; reviews migrated from beb146d have no identity.
        const answered = review.sessionId
          ? ["--session", review.sessionId]
          : review.receiptId
            ? ["--receipt", review.receiptId]
            : [];
        return {
          ...action,
          prNumber: number,
          headSha,
          record: record(
            "review-response",
            [
              "--pr",
              String(number),
              ...answered,
              "--head",
              headSha,
              "--fingerprint",
              fingerprint,
              "--change",
              "<minor|material>",
            ],
            options,
          ),
        };
      }
      if (action.kind === "request-review") {
        const number = Number(action.target.slice(3));
        const pr = prs.find((candidate) => candidate.number === number);
        const prUrl = required(pr?.url, `${action.target} URL`);
        const base = required(pr.baseRefName ?? snapshot.baseline?.branch, `${action.target} base`);
        const headSha = required(pr.headSha, `${action.target} headSha`);
        const fingerprint = required(
          action.reviewDiffFingerprint,
          `${action.target} reviewDiffFingerprint`,
        );
        const ticket = issueFor(
          pr.issueKey ?? pr.issueUuid ?? issueRef(pr.linkedIssues?.[0] ?? {}),
        );
        const prior = state.reviewEvidenceByPr?.[number];
        const previous = action.deltaFrom
          ? {
              ...(prior?.sessionId ? { previousReviewSessionId: prior.sessionId } : {}),
              ...(prior?.receiptId ? { previousReviewReceiptId: prior.receiptId } : {}),
            }
          : {};
        const brief =
          `Use ziw-code-review in independent mode on ${prUrl}. Base ${base}.\nFingerprint ${fingerprint}.` +
          (action.deltaFrom
            ? ` Review only the author's material changes since ${action.deltaFrom}. The author already fixed or declined the findings in ${previous.previousReviewSessionId ?? previous.previousReviewReceiptId ?? "the previous review report"}; do not report them again.`
            : "") +
          (ticket ? ` Criteria: ${required(ticket.url, "linked ticket URL")}.` : "");
        return {
          ...action,
          prNumber: number,
          prUrl,
          base,
          headSha,
          reviewDiffFingerprint: fingerprint,
          ...(ticket ? { ticketUrl: ticket.url } : {}),
          ...previous,
          brief,
          record: record(
            "review-request",
            [
              "--pr",
              String(number),
              "--head",
              headSha,
              "--fingerprint",
              fingerprint,
              "--session",
              "<sessionId>",
              "--receipt",
              "<receiptId>",
            ],
            options,
          ),
        };
      }
      return action;
    }),
  };
}
