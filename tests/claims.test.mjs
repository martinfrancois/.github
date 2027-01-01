import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

// Exercise the scripts GitHub runs, with API calls recorded in memory.
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
function workflow(name) {
  const yaml = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
  const [, script] = yaml.split("          script: |\n");
  return new AsyncFunction("github", "context", "core", "process", script);
}

const check = workflow("pr-claim-check");
const claim = workflow("claim-issue");
const remind = workflow("claim-reminders");
const repo = { owner: "team", repo: "project" };
const warning = {
  id: 12,
  user: { type: "Bot", login: "github-actions[bot]" },
  body: "<!-- pr-claim-check -->\n<!-- findings: #681:unassigned -->\n@alex Thanks",
};
const closingPr = (number, nameWithOwner = "team/project") => ({ number, repository: { nameWithOwner } });

async function scan({ comments = [warning], assignees = ["alex"], other = false,
                      labelled = true, cleanup = true, remove = true, deleted = false,
                      incomplete = false, references = true, events = [], issue, onLookup, queries = [], claimedDuringPost = false, rivalAtLookup = false, old = false, closingNodes, context = repo } = {}) {
  const calls = [];
  const pr = {
    number: 683, state: "OPEN", repository: { nameWithOwner: "team/project" }, createdAt: old ? "2026-10-01" : "2026-12-10", authorAssociation: "CONTRIBUTOR",
    author: { __typename: "User", login: "alex" },
    labels: { nodes: labelled ? [{ name: "claim conflict" }] : [] },
    closingIssuesReferences: {
      pageInfo: { hasNextPage: incomplete },
      nodes: [{
        number: 681, repository: { nameWithOwner: "team/project" },
        assignees: { nodes: assignees.map(login => ({ login })) },
        closedByPullRequestsReferences: { nodes: closingNodes ?? (other ? [closingPr(777)] : []) },
      }],
    },
  };
  if (!references) pr.closingIssuesReferences.nodes = [];
  const issues = { listComments() {}, listEvents() {} };
  for (const op of ["deleteComment", "updateComment", "createComment", "removeLabel", "addLabels"]) {
    issues[op] = async args => {
      calls.push([op, args]);
      if (claimedDuringPost && op === "createComment") {
        if (old) pr.labels.nodes = [];
        comments = [{ ...warning, body: args.body }];
        pr.closingIssuesReferences.nodes[0].assignees.nodes = [{ login: "alex" }];
      }
      if (deleted && ["updateComment", "deleteComment"].includes(op)) throw Object.assign(new Error(), { status: 404 });
    };
  }
  await check({
    rest: { issues },
    paginate: async method => {
      onLookup?.(pr);
      if (rivalAtLookup) {
        pr.closingIssuesReferences.nodes[0].closedByPullRequestsReferences.nodes = [closingPr(777)];
      }
      return method === issues.listEvents ? events : comments;
    },
    graphql: async (query, variables) => {
      queries.push({query, variables});
      const page = { nodes: [structuredClone(pr)], pageInfo: {} };
      return { repository: { pullRequests: page, issue: { closedByPullRequestsReferences: page }, pullRequest: page.nodes[0] } };
    },
  }, { repo: context, payload: { issue } }, { info() {} }, { env: {
    CONFLICT_LABEL: "claim conflict", SKIP_OPENED_BEFORE: "2026-11-09",
    CLEANUP_ONLY: String(cleanup), DELETE_RESOLVED: String(remove),
  } });
  return calls;
}

test("a successful claim removes the label and the bot warning", async () => {
  const calls = await scan();
  assert.deepEqual(calls, [
    ["removeLabel", { ...repo, issue_number: 683, name: "claim conflict" }],
    ["deleteComment", { ...repo, comment_id: 12 }],
  ]);
  assert.deepEqual(await scan({ comments: [], labelled: false }), []);
});

test("cleanup leaves human and other bot comments alone, including copied markers", async () => {
  const comments = [
    { ...warning, id: 8, user: { type: "User", login: "alex" } },
    { ...warning, id: 9, user: { type: "Bot", login: "other[bot]" } },
    { ...warning, id: 10, body: "a different workflow" },
    { ...warning, body: warning.body.replace("#681:unassigned", "none") },
  ];
  const calls = await scan({ comments, labelled: false, deleted: true });
  assert.deepEqual(calls, [["deleteComment", { ...repo, comment_id: 12 }]]);
});

test("a remaining conflict updates the warning and a denied claim leaves it alone", async () => {
  const calls = await scan({ other: true });
  assert.deepEqual(calls.map(([op]) => op), ["updateComment"]);
  assert.match(calls[0][1].body, /#777/);
  assert.doesNotMatch(calls[0][1].body, /#681:unassigned/);
  assert.deepEqual(await scan({ assignees: [] }), []);
  assert.deepEqual(await scan({ incomplete: true }), []);
});

test("a cleanup scan never opens new warnings and scheduled scans still do", async () => {
  const options = { comments: [], labelled: false, assignees: [] };
  assert.deepEqual(await scan(options), []);
  const created = await scan({ ...options, cleanup: false });
  assert.deepEqual(created.map(([op]) => op), ["addLabels", "createComment"]);
  assert.equal((await scan({ cleanup: false, remove: false }))[1][0], "updateComment");
});

async function take({ outputs = {}, warnings = [], comment = "/take", comments = [], linked = [], mentioned = [], queries = [], ...overrides } = {}) {
  const issues = {
    get: async () => ({ data: { state: "open", assignees: [], labels: [{ name: "help wanted" }] } }),
    addAssignees: async () => ({ data: { assignees: [{ login: "alex" }] } }),
    listComments() {},
    listForRepo() {},
    createComment() {},
    ...overrides,
  };
  await claim({
    rest: { issues },
    paginate: async method => {
      if (method === issues.listForRepo) assert.fail("must not check held-issue count");
      return comments;
    },
    graphql: async (query) => {
      queries.push(query);
      return { repository: { issue: {
        closedByPullRequestsReferences: { nodes: linked },
        timelineItems: { nodes: mentioned.map(pr => ({ source: pr })) },
      } } };
    },
  }, { repo, issue: { number: 681 }, payload: { comment: { body: comment, user: { login: "alex" } } } },
  { setOutput: (key, value) => { outputs[key] = value; }, warning: message => warnings.push(message) },
  { env: { CLAIM_LABELS: "help wanted", BLOCKING_LABELS: "" } });
  return outputs;
}

test("contributors can claim issues without a limit", async () => {
  const replies = [];
  assert.deepEqual(await take({ createComment: ({ body }) => replies.push(body) }), { claimed: "true" });
  assert.match(replies[0], /this issue is now yours/);
  const hints = [];
  await take({ comment: "can I take this", createComment: ({ body }) => hints.push(body) });
  assert.match(hints[0], /comment `\/take`/);
});

// Runs the reminders for one assigned issue. `pulls` maps an issue to the pull
// requests that close or mention it.
async function runReminders({ pulls = {}, timeline = [] }) {
  const calls = [];
  await remind({
    rest: { repos: {
      getCollaboratorPermissionLevel: async () => ({ data: { permission: "read" } }),
    }, issues: {
      listForRepo() {},
      listEventsForTimeline() {},
      createComment: async ({ issue_number, body }) => { calls.push(["comment", issue_number, body]); },
    } },
    paginate: async (_method, { assignee, issue_number }) => {
      if (issue_number !== undefined) return timeline;
      if (assignee === "*") return timeline.length ? [{ number: 1, assignees: [{ login: "alex" }] }] : [];
      assert.fail("must not list issues per contributor");
    },
    graphql: async (query, variables) => {
      assert.doesNotMatch(query, /issues\(states: OPEN/);
      const prs = (pulls[variables.number] ?? []).map(({ closes, ...pr }) => ({
        closes, pr: { number: 9, state: "OPEN", author: { login: "alex" },
                      repository: { nameWithOwner: "team/project" }, ...pr },
      }));
      return { repository: { issue: {
        closedByPullRequestsReferences: { nodes: prs.filter(p => p.closes).map(p => p.pr) },
        timelineItems: { nodes: prs.filter(p => !p.closes).map(p => ({ source: p.pr })) },
      } } };
    },
  }, { repo }, { info() {}, warning() {} }, { env: {
    NUDGE_AFTER_DAYS: "14", UNASSIGN_AFTER_DAYS: "7",
  } });
  return calls;
}

test("only pull requests here stop a reminder or restart the inactivity timer", async () => {
  const timeline = [{ event: "assigned", assignee: { login: "alex" }, created_at: "2020-01-01T00:00:00Z" }];
  // GitHub lists a pull request elsewhere as closing the issue when it says "Fixes team/project#1".
  for (const closes of [false, true]) for (const state of ["OPEN", "MERGED", "CLOSED"]) {
    const closedAt = state === "OPEN" ? null : new Date().toISOString();
    const run = nameWithOwner => runReminders({
      timeline, pulls: { 1: [{ closes, state, closedAt, repository: { nameWithOwner } }] },
    });
    for (const elsewhere of ["alex/project", "team/other"]) {
      const calls = await run(elsewhere);
      assert.deepEqual(calls.map(([op, id]) => [op, id]), [["comment", 1]], `${state} in ${elsewhere}, closes: ${closes}`);
    }
    assert.deepEqual(await run("Team/Project"), [], `${state}, closes: ${closes}`);
  }
});

async function untake({ comment = "/untake", assignees = ["alex", "sam"], state = "open", ...options } = {}) {
  const calls = [];
  const outputs = await take({
    comment,
    get: async () => ({ data: { state, assignees: assignees.map(login => ({ login })), labels: [] } }),
    addAssignees: async () => assert.fail("must not assign anyone"),
    removeAssignees: async args => { calls.push(["remove", args.assignees]); },
    createComment: async ({ body }) => { calls.push(["reply", body]); },
    ...options,
  });
  assert.deepEqual(outputs, {});
  return calls;
}

test("/take and /untake accept trailing text and surrounding whitespace, while ignoring quotes, code and lookalikes", async () => {
  for (const comment of [
    "/take",
    "/ take",
    "  /   take - I'll fix this  ",
    "/\u00A0take",
    "   /take   ",
    "    /take - on it   ",
    "/take - I'll fix this with a test.",
    "/take: working on it",
    "/TAKE!\nDetails below",
    "I found the bug.\n\n/take - opening a PR soon",
    "I found the bug.\n\t/take now",
    "> earlier quote\n\n/take I'll handle this",
  ]) {
    assert.deepEqual(await take({ comment }), { claimed: "true" }, `expected claim for: ${JSON.stringify(comment)}`);
  }

  for (const comment of [
    "> /take - quoted",
    "> earlier quote\n\n    /take example",
    "> earlier quote\n    /take example",
    "# Example\n    /take",
    "---\n    /take",
    "```\n/take - fenced\n```",
    "````md\n```\n/take example\n```\n````",
    "To claim an issue, write:\n\n    /take",
    "To claim an issue, write:\n\n    line 1\n    /take",
    "To claim an issue, write:\n\n\t/take",
    "Please use /take here",
    "Please use / take here",
    "/\ntake",
    "/taken already?",
    "/ taken already?",
    "/takeover",
    "/take/path/to/file",
    "/ take/path/to/file",
  ]) {
    assert.deepEqual(await take({ comment }), {}, `expected no claim for: ${JSON.stringify(comment)}`);
  }

  for (const comment of [
    "  /untake  ",
    "/ untake",
    "/ untake - sorry, no time this week",
    "No longer free.\n/untake: someone else can grab it",
    "No longer free.\n\t/untake now",
  ]) {
    assert.deepEqual((await untake({ comment })).map(([op]) => op), ["remove", "reply"]);
  }

  for (const comment of [
    "> earlier quote\n\n    /untake example",
    "# Example\n    /untake",
    "````md\n```\n/untake example\n```\n````",
    "/untaken",
    "/ untaken",
    "/\nuntake",
    "/untake/path",
    "To give up:\n\n    /untake",
    "To give up:\n\n\t/untake",
  ]) {
    assert.deepEqual(await untake({ comment }), []);
  }
});

test("/untake removes only the commenter and names their open pull request", async () => {
  const calls = await untake();
  assert.deepEqual(calls.map(([op]) => op), ["remove", "reply"]);
  assert.deepEqual(calls[0][1], ["alex"]);
  const linked = [{ ...closingPr(5), author: { login: "alex" } }, { ...closingPr(6), author: { login: "sam" } }];
  const [, [, body]] = await untake({ linked });
  assert.match(body, /#5/);
  assert.doesNotMatch(body, /#6/);
});

test("/untake changes nothing for someone else, on a closed issue or inside a quote", async () => {
  for (const options of [{ assignees: ["sam"] }, { state: "closed" }]) {
    assert.deepEqual((await untake(options)).map(([op]) => op), ["reply"]);
  }
  for (const comment of ["> /untake", "```\n/untake\n```", "use /untake here"]) {
    assert.deepEqual(await untake({ comment }), []);
  }
});

test("giving up in plain words points the assignee to /untake once", async () => {
  const comment = "Sorry, I’m no longer working on this.";
  const calls = await untake({ comment });
  assert.deepEqual(calls.map(([op]) => op), ["reply"]);
  assert.match(calls[0][1], /`\/untake`/);
  assert.deepEqual(await untake({ comment, comments: [{ user: { type: "Bot" }, body: calls[0][1] }] }), []);
  assert.deepEqual(await untake({ comment, assignees: ["sam"] }), []);
  for (const staying of ["Please don't unassign me, I'm working on this.", "I haven’t stopped working on it.", "I'm not giving up on this."]) {
    assert.deepEqual(await untake({ comment: staying }), []);
  }
  assert.equal((await untake({ comment: "Please unassign me." })).length, 1);
});

test("only an assignment confirmed by GitHub signals cleanup", async () => {
  assert.deepEqual(await take(), { claimed: "true" });
  assert.deepEqual(await take({ addAssignees: async () => ({ data: { assignees: [] } }) }), {});
});

test("a failed confirmation comment warns without blocking cleanup", async () => {
  const warnings = [];
  const outputs = await take({
    warnings,
    async createComment() { throw Object.assign(new Error("private response"), { status: 502 }); },
  });
  assert.deepEqual(outputs, { claimed: "true" });
  assert.deepEqual(warnings, ["GitHub assigned the issue, but the confirmation comment failed."]);
});

test("an assignment error fails the job without signalling cleanup", async () => {
  const outputs = {};
  await assert.rejects(take({
    outputs,
    async addAssignees() { throw new Error("assignment failed"); },
  }), /assignment failed/);
  assert.deepEqual(outputs, {});
});

test("unlabelled legacy notices also clear after removing the closing reference", async () => {
  const comments = [{ ...warning, body: "<!-- pr-claim-check -->\n@alex Thanks, everything this check raised earlier is resolved." }];
  const calls = await scan({ comments, labelled: false, references: false });
  assert.deepEqual(calls, [["deleteComment", { ...repo, comment_id: 12 }]]);
});

test("a partial page still reports known conflicts and never erases earlier findings", async () => {
  const options = { incomplete: true, assignees: [], labelled: false, cleanup: false };
  const calls = await scan({ ...options, comments: [] });
  assert.deepEqual(calls.map(([op]) => op), ["addLabels", "createComment"]);
  assert.deepEqual(await scan({ ...options, other: true }), []);
});

test("a returning conflict respects manual removal of the label", async () => {
  const options = { assignees: [], labelled: false, comments: [], cleanup: false };
  const event = { event: "unlabeled", label: { name: "claim conflict" }, actor: { login: "sam" } };
  const manual = await scan({ ...options, events: [event] });
  assert.deepEqual(manual.map(([op]) => op), ["createComment"]);
  const automatic = await scan({ ...options, events: [{ ...event, actor: warning.user }] });
  assert.deepEqual(automatic.map(([op]) => op), ["addLabels", "createComment"]);
});

test("scheduled scans remember manual label removal even without deletion enabled", async () => {
  const events = [{ event: "unlabeled", label: { name: "claim conflict" }, actor: {login:"sam"} }];
  const calls = await scan({ events, comments: [], labelled: false, assignees: [], cleanup: false, remove: false });
  assert.deepEqual(calls.map(([op]) => op), ["createComment"]);
});

test("an incomplete result with a known conflict supersedes a resolution notice", async () => {
  const comments = [{ ...warning, body: warning.body.replace("#681:unassigned", "none") }];
  const calls = await scan({ comments, incomplete: true, other: true, labelled: false });
  assert.equal(calls[0][0], "updateComment");
  assert.match(calls[0][1].body, /#777/);
});

test("cleanup can edit a warning without a label or closing reference", async () => {
  const calls = await scan({ references: false, labelled: false, remove: false });
  assert.equal(calls[0][0], "updateComment");
  assert.match(calls[0][1].body, /findings: none/);
});

test("a claim only reads comments on PRs closing that issue", async () => {
  const unrelated = { issue: { number: 9 }, onLookup: () => assert.fail("unexpected lookup") };
  assert.deepEqual(await scan(unrelated), []);
  assert.equal((await scan({ issue: { number: 681 } }))[1][0], "deleteComment");
});

test("cleanup also clears a resolved label if the warning is gone", async () => {
  const calls = await scan({ comments: [] });
  assert.deepEqual(calls.map(([op]) => op), ["removeLabel"]);
  assert.deepEqual(await scan({ comments: [], other: true }), []);
});

test("claim cleanup queries the linked PRs directly", async () => {
  const queries = [];
  await scan({ issue: { number: 681 }, queries });
  assert.match(queries[0].query, /issue\(number: \$claimed\)/);
  assert.doesNotMatch(queries[0].query, /pullRequests\(states: OPEN/);
  assert.equal(queries[0].variables.claimed, 681);
});

test("a scheduled warning posted during a claim is removed on the live recheck", async () => {
  const calls = await scan({ cleanup: false, comments: [], assignees: [], claimedDuringPost: true });
  assert.deepEqual(calls.map(([op]) => op), ["createComment", "removeLabel", "deleteComment"]);
});

test("a warning removed by another run does not interrupt a scan", async () => {
  const calls = await scan({ cleanup: false, other: true, deleted: true });
  assert.deepEqual(calls.map(([op]) => op), ["updateComment"]);
});

test("a competing PR linked before cleanup keeps the updated warning", async () => {
  const comments = [{ ...warning, body: warning.body.replace("#681:unassigned", "#681:open:777") }];
  const calls = await scan({ comments, rivalAtLookup: true });
  assert.deepEqual(calls, []);
});

test("a scheduled scan undoes its own stale post even on an older PR", async () => {
  const calls = await scan({ cleanup: false, comments: [], assignees: [], claimedDuringPost: true, old: true });
  assert.deepEqual(calls.map(([op]) => op), ["createComment", "deleteComment"]);
});

test("a label edit does not trigger a second read of comments against stale findings", async () => {
  let reads = 0;
  const calls = await scan({ onLookup(pr) {
    if (++reads === 1) pr.labels.nodes.push({ name: "bug" });
    else pr.closingIssuesReferences.nodes[0].closedByPullRequestsReferences.nodes = [closingPr(777)];
  }});
  assert.equal(reads, 1);
  assert.equal(calls[1][0], "deleteComment");
});

test("the default scan resolves its warning when both the reference and label disappear", async () => {
  const calls = await scan({ cleanup: false, remove: false, onLookup(pr) {
    pr.labels.nodes = [];
    pr.closingIssuesReferences.nodes = [];
  }});
  assert.equal(calls[0][0], "updateComment");
  assert.match(calls[0][1].body, /findings: none/);
});

test("a newly unlabelled older PR receives no new warning", async () => {
  const calls = await scan({ cleanup: false, old: true, comments: [], assignees: [], onLookup(pr) {
    pr.labels.nodes = [];
  }});
  assert.deepEqual(calls, []);
});

test("cleanup leaves a PR alone when it now closes a different issue", async () => {
  const calls = await scan({ issue: { number: 681 }, onLookup(pr) {
    pr.closingIssuesReferences.nodes[0].number = 682;
    pr.closingIssuesReferences.nodes[0].assignees.nodes = [];
  }});
  assert.deepEqual(calls, []);
});

test("/take and /untake only count pull requests from this repository", async () => {
  const forkPr = { ...closingPr(4, "alex/project"), state: "OPEN", author: { login: "sam" } };
  const otherRepoPr = { ...closingPr(3, "team/other"), state: "OPEN", author: { login: "sam" } };
  const herePr = { ...closingPr(5, "Team/Project"), state: "OPEN", author: { login: "sam" } };

  assert.deepEqual(await take({ linked: [forkPr, otherRepoPr] }), { claimed: "true" });
  assert.deepEqual(await take({ mentioned: [forkPr, { ...forkPr, state: "CLOSED" }] }), { claimed: "true" });

  const replies = [];
  const queries = [];
  const blocked = await take({
    linked: [forkPr, herePr],
    mentioned: [{ ...forkPr, number: 2, state: "OPEN" }],
    createComment: ({ body }) => replies.push(body),
    queries,
  });
  assert.deepEqual(blocked, {});
  assert.equal(replies.length, 1);
  assert.match(replies[0], /already an open pull request/);
  assert.match(replies[0], /#5\b/);
  assert.doesNotMatch(replies[0], /#4\b|#2\b|#3\b/);
  assert.match(queries[0], /closedByPullRequestsReferences\(first: 50[^)]*\)\s*\{\s*nodes \{ number author \{ login \} repository \{ nameWithOwner \} \}/);

  assert.deepEqual(await take({ mentioned: [{ ...herePr }] }), {});

  const calls = await untake({ linked: [{ ...forkPr, author: { login: "alex" } }] });
  assert.deepEqual(calls.map(([op]) => op), ["remove", "reply"]);
  assert.match(calls[1][1], /If you want to pick it up again/);
  assert.doesNotMatch(calls[1][1], /Nobody else/);
});

test("the claim check only counts competing pull requests from this repository", async () => {
  assert.deepEqual(await scan({
    closingNodes: [closingPr(2, "alex/project"), closingPr(3, "team/other")],
    comments: [], labelled: false, cleanup: false,
  }), []);

  const queries = [];
  const calls = await scan({
    closingNodes: [closingPr(2, "alex/project"), closingPr(683, "alex/project"), closingPr(777, "Team/Project")],
    comments: [], labelled: false, cleanup: false, queries,
  });
  assert.deepEqual(calls.map(([op]) => op), ["addLabels", "createComment"]);
  assert.match(calls[1][1].body, /#777\b/);
  assert.doesNotMatch(calls[1][1].body, /#2\b|#3\b/);
  // GitHub may spell the repository differently in the event and in the API answer.
  const otherCase = await scan({
    context: { owner: "Team", repo: "Project" }, closingNodes: [closingPr(777)],
    comments: [], labelled: false, cleanup: false,
  });
  assert.deepEqual(otherCase.map(([op]) => op), ["addLabels", "createComment"]);
  assert.match(queries[0].query, /closedByPullRequestsReferences\(first: 20[^)]*\)\s*\{\s*nodes \{ number author \{ login \} repository \{ nameWithOwner \} \}/);
});

test("the author's own other pull request is no claim conflict", async () => {
  const own = { ...closingPr(777), author: { login: "alex" } };
  const comments = [{ ...warning, body: warning.body.replace("#681:unassigned", "#681:open:777") }];
  const scheduled = { cleanup: false, remove: false };
  const cleared = await scan({ ...scheduled, comments, closingNodes: [own] });
  assert.deepEqual(cleared.map(([op]) => op), ["removeLabel", "updateComment"]);
  assert.match(cleared[1][1].body, /findings: none/);
  const fresh = { ...scheduled, comments: [], labelled: false };
  assert.deepEqual(await scan({ ...fresh, closingNodes: [own] }), []);

  // Someone else's pull request, a deleted account's, or a missing claim still counts.
  for (const author of [{ login: "sam" }, null]) {
    const calls = await scan({ ...fresh, closingNodes: [own, { ...closingPr(778), author }] });
    assert.deepEqual(calls.map(([op]) => op), ["addLabels", "createComment"]);
    assert.match(calls[1][1].body, /findings: #681:open:778 /);
  }
  const unclaimed = await scan({ ...fresh, assignees: [], closingNodes: [own] });
  assert.match(unclaimed[1][1].body, /findings: #681:unassigned /);
});
