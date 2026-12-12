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
const repo = { owner: "team", repo: "project" };
const warning = {
  id: 12,
  user: { type: "Bot", login: "github-actions[bot]" },
  body: "<!-- pr-claim-check -->\n<!-- findings: #681:unassigned -->\n@alex Thanks",
};

async function scan({ comments = [warning], assignees = ["alex"], other = false,
                      labelled = true, cleanup = true, remove = true, deleted = false,
                      incomplete = false } = {}) {
  const calls = [];
  const pr = {
    number: 683, createdAt: "2026-12-10", authorAssociation: "CONTRIBUTOR",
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
  const issues = { listComments() {} };
  for (const op of ["deleteComment", "updateComment", "createComment", "removeLabel", "addLabels"]) {
    issues[op] = async args => {
      calls.push([op, args]);
      if (deleted && op === "deleteComment") throw Object.assign(new Error(), { status: 404 });
    };
  }
  await check({
    rest: { issues }, paginate: async () => comments,
    graphql: async () => ({ repository: { pullRequests: { nodes: [pr], pageInfo: {} } } }),
  }, { repo }, { info() {} }, { env: {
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

test("only an assignment confirmed by GitHub signals cleanup", async () => {
  for (const accepted of [true, false]) {
    const outputs = {};
    const issues = {
      get: async () => ({ data: { state: "open", assignees: [], labels: [{name:"help wanted"}] } }),
      addAssignees: async () => ({ data: { assignees: accepted ? [{ login: "alex" }] : [] } }),
      createComment() {},
    };
    await claim({
      rest: { issues }, paginate: async () => [],
      graphql: async () => ({ repository: { issue: {
        closedByPullRequestsReferences: { nodes: [{number:683,author:{login:"alex"}}] },
        timelineItems: { nodes: [] },
      } } }),
    }, { repo, issue: {number:681}, payload: { comment: {body:"/take",user:{login:"alex"}} } },
    { setOutput: (key, value) => { outputs[key] = value; } },
    { env: { CLAIM_LABELS: "help wanted", MAX_OPEN_CLAIMS: "3", BLOCKING_LABELS: "" } });
    assert.equal(outputs.claimed, accepted ? "true" : undefined);
  }
});
