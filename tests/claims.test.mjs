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

async function scan({ comments = [warning], assignees = ["alex"], other = false,
                      labelled = true, cleanup = true, remove = true, deleted = false,
                      incomplete = false, references = true, events = [], issue, onLookup, queries = [], claimedDuringPost = false, rivalAtLookup = false, old = false } = {}) {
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
        closedByPullRequestsReferences: { nodes: other ? [{ number: 777 }] : [] },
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
        pr.closingIssuesReferences.nodes[0].closedByPullRequestsReferences.nodes = [{ number: 777 }];
      }
      return method === issues.listEvents ? events : comments;
    },
    graphql: async (query, variables) => {
      queries.push({query, variables});
      const page = { nodes: [structuredClone(pr)], pageInfo: {} };
      return { repository: { pullRequests: page, issue: { closedByPullRequestsReferences: page }, pullRequest: page.nodes[0] } };
    },
  }, { repo, payload: { issue } }, { info() {} }, { env: {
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

async function take({ outputs = {}, warnings = [], exclude = false, held = [], pulls = [],
                      comment = "/take", comments = [], linked = [], ...overrides } = {}) {
  const issues = {
    get: async () => ({ data: { state: "open", assignees: [], labels: [{ name: "help wanted" }] } }),
    addAssignees: async () => ({ data: { assignees: [{ login: "alex" }] } }),
    listComments() {},
    createComment() {},
    ...overrides,
  };
  await claim({
    rest: { issues },
    paginate: async method => method === issues.listComments ? comments : held,
    graphql: async (query, variables) => {
      if (query.includes("node(id:")) {
        return { node: pulls.find(pr => pr.id === variables.id).next };
      }
      if (query.includes("pullRequests(")) {
        assert.match(query, /states: OPEN/);
        const start = Number(variables.after ?? 0);
        const nodes = pulls.slice(start, start + 3);
        return { repository: { pullRequests: {
          nodes, pageInfo: { hasNextPage: start + 3 < pulls.length, endCursor: String(start + 3) },
        } } };
      }
      return { repository: { issue: {
        closedByPullRequestsReferences: { nodes: linked },
        timelineItems: { nodes: [] },
      } } };
    },
  }, { repo, issue: { number: 681 }, payload: { comment: { body: comment, user: { login: "alex" } } } },
  { setOutput: (key, value) => { outputs[key] = value; }, warning: message => warnings.push(message) },
  { env: { CLAIM_LABELS: "help wanted", MAX_OPEN_CLAIMS: "3",
    EXCLUDE_OPEN_PRS: String(exclude), BLOCKING_LABELS: "" } });
  return outputs;
}

test("without the open PR exclusion, the cap counts every held issue but no pull requests", async () => {
  const held = [{ number: 1 }, { number: 2 }, { number: 3 }];
  const options = { exclude: false, held: [...held, { number: 4, pull_request: {} }] };
  const replies = [];
  assert.deepEqual(await take({
    ...options,
    createComment: ({ body }) => replies.push(body),
  }), {});
  assert.match(replies[0], /already hold 3 open issues/);
  options.held.shift();
  assert.deepEqual(await take(options), { claimed: "true" });
});

function openPR({ title = "", body = "", messages = [], closes = [], author = "alex" } = {}) {
  const page = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
  return {
    author: { login: author }, title, body,
    closingIssuesReferences: page(closes.map(number => ({ number, repository: { nameWithOwner: "team/project" } }))),
    commits: page(messages.map(message => ({ commit: { message } }))),
  };
}

test("concurrent claims by one contributor wait for each other without dropping pending claims", () => {
  const yaml = readFileSync(new URL("../.github/workflows/claim-issue.yml", import.meta.url), "utf8");
  const block = yaml.match(/^    concurrency:\n(?:      .+\n)+/m)?.[0];
  assert.match(block, /group: .*inputs\.exclude-open-prs.*github\.event\.comment\.user\.login/);
  assert.match(block, /\n      queue: max\n$/);
  assert.doesNotMatch(block, /cancel-in-progress/);
  assert.equal(yaml.match(/^ +queue:/gm)?.length, 1);
});

test("issues with the contributor's own open PR don't count unless a repository opts out", () => {
  const yaml = readFileSync(new URL("../.github/workflows/claim-issue.yml", import.meta.url), "utf8");
  assert.match(yaml, /^      exclude-open-prs:\n(?: {8}.+\n)* {8}default: true\n/m);
});

test("six covered issues leave three slots, and a matching PR bypasses a full quota", async () => {
  const held = Array.from({ length: 8 }, (_, i) => ({ number: i + 1 }));
  const pulls = [
    openPR({ title: "Fix **#1**" }), openPR({ body: "Part of #2" }),
    openPR({ messages: ["fix: handle edge case (#3)"] }), openPR({ closes: [4] }),
    openPR({ body: "See <https://github.com/team/project/issues/5>" }),
    openPR({ title: "Fix Team/Project#6" }),
  ];
  const replies = [];
  const options = { exclude: true, held, pulls, createComment: ({ body }) => replies.push(body) };
  assert.deepEqual(await take(options), { claimed: "true" });
  held.push({ number: 9 });
  assert.deepEqual(await take(options), {});
  assert.match(replies.at(-1), /#7, #8, #9/);
  assert.match(replies.at(-1), /open pull request/);
  pulls.push(openPR({ messages: ["Part of #681"] }));
  assert.deepEqual(await take(options), { claimed: "true" });
  assert.deepEqual(await take({ ...options, exclude: false }), {});
});

test("an issue referenced beyond the first page of commits still qualifies", async () => {
  const pr = openPR();
  pr.id = "pr-1";
  pr.commits.pageInfo = { hasNextPage: true, endCursor: "next" };
  pr.next = openPR({ messages: ["Fixes #681"] });
  const held = [{ number: 1 }, { number: 2 }, { number: 3 }];
  assert.deepEqual(await take({ held, exclude: true, pulls: [pr] }), { claimed: "true" });
});

test("other authors, foreign issues and lookalike numbers leave the quota full", async () => {
  const replies = [];
  const options = {
    exclude: true, held: [{ number: 1 }, { number: 2 }, { number: 3 }],
    pulls: [
      openPR({ author: "sam", title: "Fix #1" }),
      openPR({ body: "[#1](https://github.com/other/project/issues/1)\n~~~\n#2\n~~~" }),
      openPR({ body: "other/project#1 #20 https://github.com/other/project/issues/3" }),
      openPR({ body: "<!-- Example #1 -->\n> Fix #2\n`#3`" }),
    ],
    createComment: ({ body }) => replies.push(body),
  };
  assert.deepEqual(await take(options), {});
  await take({ ...options, comment: "can I take this" });
  assert.equal(replies.length, 2);
  for (const reply of replies) assert.match(reply, /#1, #2, #3/);
});

// A refusal exactly as the claim workflow writes it, so both workflows must agree
// on the marker.
async function refusal(number, { hoursAgo = 2, ...options } = {}) {
  let text;
  await take({
    held: [{ number: 1 }, { number: 2 }, { number: 3 }],
    createComment: ({ body }) => { text = body; }, ...options,
  });
  return { number, comments: [botComment(text, { id: number * 10, hoursAgo })] };
}

function botComment(body, { id = 1, hoursAgo = 1, login = "github-actions" } = {}) {
  return {
    databaseId: id, body, author: { __typename: "Bot", login },
    createdAt: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
  };
}

// Runs the reminders for a contributor who holds `held`. `pulls` maps an issue
// to the pull requests that close or mention it.
async function room({ issues, held = [1, 2], pulls = {}, exclude = true, blocking = "", timeline = [] }) {
  const calls = [];
  const openIssues = held.map(number => ({ number, assignees: [] }));
  await remind({
    rest: { repos: {
      getCollaboratorPermissionLevel: async () => ({ data: { permission: "read" } }),
    }, issues: {
      listForRepo() {},
      listEventsForTimeline() {},
      updateComment: async ({ comment_id, body }) => {
        calls.push(["update", comment_id]);
        for (const issue of issues) for (const c of issue.comments) if (c.databaseId === comment_id) c.body = body;
      },
      createComment: async ({ issue_number, body }) => { calls.push(["comment", issue_number, body]); },
    } },
    paginate: async (_method, { assignee, issue_number }) => {
      if (issue_number !== undefined) return timeline;
      if (assignee === "*") return timeline.length ? [{ number: 1, assignees: [{ login: "alex" }] }] : [];
      return openIssues;
    },
    graphql: async (query, variables) => {
      if (query.includes("issues(states: OPEN")) {
        return { repository: { issues: { pageInfo: { hasNextPage: false }, nodes: issues.map(issue => ({
          number: issue.number, labels: { nodes: (issue.labels ?? []).map(name => ({ name })) },
          issueDependenciesSummary: { blockedBy: issue.blockedBy ?? 0 }, comments: { nodes: issue.comments },
        })) } } };
      }
      const prs = (pulls[variables.number] ?? []).map(({ closes, ...pr }) => ({
        closes, pr: { number: 9, state: "OPEN", title: "", body: "", author: { login: "alex" },
                      repository: { nameWithOwner: "team/project" }, ...pr },
      }));
      return { repository: { issue: {
        closedByPullRequestsReferences: { nodes: prs.filter(p => p.closes).map(p => p.pr) },
        timelineItems: { nodes: prs.filter(p => !p.closes).map(p => ({ source: p.pr })) },
      } } };
    },
  }, { repo }, { info() {}, warning() {} }, { env: {
    NUDGE_AFTER_DAYS: "14", UNASSIGN_AFTER_DAYS: "7", MAX_OPEN_CLAIMS: "3",
    EXCLUDE_OPEN_PRS: String(exclude), CLAIM_LABELS: "help wanted", BLOCKING_LABELS: blocking,
  } });
  return calls;
}

test("a refused contributor hears once, in one comment, that there is room again", async () => {
  const issues = [await refusal(8, { hoursAgo: 1 }), await refusal(7, { hoursAgo: 3 })];
  assert.deepEqual(await room({ issues, held: [1, 2, 3] }), []);
  const calls = await room({ issues });
  assert.deepEqual(calls.map(([op, id]) => [op, id]), [["update", 70], ["update", 80], ["comment", 7]]);
  assert.match(calls[2][2], /^@alex You have room for another issue here.*#7, #8\. Comment `\/take`/);
  assert.deepEqual(await room({ issues }), []);
  for (const options of [{ exclude: false }, { comment: "can I take this" }]) {
    const [, [, , body]] = await room({ issues: [await refusal(7, options)] });
    assert.match(body, /this one is still free/);
  }
});

test("both workflows read issue references with the same code", () => {
  const block = name => readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8")
    .match(/\/\/ Same block in[^]*?\/\/ End of the same block\./)[0];
  assert.equal(block("claim-reminders"), block("claim-issue"));
});

test("only pull requests here stop a reminder or restart the inactivity timer", async () => {
  const timeline = [{ event: "assigned", assignee: { login: "alex" }, created_at: "2020-01-01T00:00:00Z" }];
  // GitHub lists a pull request elsewhere as closing the issue when it says "Fixes team/project#1".
  for (const closes of [false, true]) for (const state of ["OPEN", "MERGED", "CLOSED"]) {
    const closedAt = state === "OPEN" ? null : new Date().toISOString();
    const run = nameWithOwner => room({
      issues: [], timeline, pulls: { 1: [{ closes, state, closedAt, repository: { nameWithOwner } }] },
    });
    for (const elsewhere of ["alex/project", "team/other"]) {
      const calls = await run(elsewhere);
      assert.deepEqual(calls.map(([op, id]) => [op, id]), [["comment", 1]], `${state} in ${elsewhere}, closes: ${closes}`);
    }
    assert.deepEqual(await run("Team/Project"), [], `${state}, closes: ${closes}`);
  }
});

test("an open pull request frees a slot in the reminder as it does for /take", async () => {
  const run = async (pr, options) =>
    (await room({ issues: [await refusal(7)], held: [1, 2, 3], pulls: { 1: [pr] }, ...options })).length > 0;
  assert.equal(await run({ closes: true }), true);
  assert.equal(await run({ body: "Part of team/project#1" }), true);
  for (const pr of [{ body: "> Fix #1" }, { body: "Part of #12" }, { closes: true, state: "CLOSED" }, { closes: true, author: { login: "sam" } }]) {
    assert.equal(await run(pr), false);
  }
  assert.equal(await run({ closes: true }, { exclude: false }), false);
});

test("the reminder skips issues that are taken, blocked, answered since, stale or not refused by the bot", async () => {
  const issue = await refusal(7);
  assert.deepEqual(await room({ issues: [issue], pulls: { 7: [{ author: { login: "sam" } }] } }), []);
  assert.deepEqual(await room({ issues: [{ ...issue, blockedBy: 1 }], blocking: "blocked" }), []);
  assert.deepEqual(await room({ issues: [{ ...issue, labels: ["blocked"] }], blocking: "blocked" }), []);
  const later = botComment("@alex Thanks for letting us know.", { hoursAgo: 0 });
  assert.deepEqual(await room({ issues: [{ ...issue, comments: [...issue.comments, later] }] }), []);
  assert.deepEqual(await room({ issues: [await refusal(7, { hoursAgo: 31 * 24 })] }), []);
  const copied = botComment(issue.comments[0].body, { login: "other-bot" });
  assert.deepEqual(await room({ issues: [{ ...issue, comments: [copied] }] }), []);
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
  const linked = [{ number: 5, author: { login: "alex" } }, { number: 6, author: { login: "sam" } }];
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
    else pr.closingIssuesReferences.nodes[0].closedByPullRequestsReferences.nodes = [{ number: 777 }];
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
