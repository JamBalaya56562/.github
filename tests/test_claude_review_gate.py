"""Exercise the actual inline review scripts without Claude or GitHub credentials."""
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest


WORKFLOW = (Path(__file__).resolve().parents[1] / ".github/workflows/claude-review.yml").read_text(encoding="utf-8")


def script(name):
    step = WORKFLOW.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
    return textwrap.dedent(step.split("        run: |\n", 1)[1])


def result(**kw):
    return dict(type="result", subtype="success", session_id="session",
                is_error=False, duration_ms=1234, num_turns=1,
                structured_output=dict(findings=[], minor=[], dropped=[], checked=0,
                                       complete=True, summary="Synthetic successful review"),
                **kw)


def error(status=None, **kw):
    return {**result(), "is_error": True, "api_error_status": status,
            "structured_output": None, **kw}


def assistant(**kw):
    return dict(type="assistant", session_id="session", parent_tool_use_id=None,
                message={"content": []}, **kw)


class GateTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.execution = self.root / "claude-execution-output.json"
        self.summary = self.root / "summary"
        self.output = self.root / "outputs"

    def run_step(self, source, **env):
        return subprocess.run([sys.executable, "-I", "-c", source],
                              cwd=self.root, capture_output=True, text=True,
                              env={**os.environ, "RUNNER_TEMP": str(self.root),
                                   "GITHUB_STEP_SUMMARY": str(self.summary),
                                   "GITHUB_OUTPUT": str(self.output),
                                   "EXECUTION_FILE": str(self.execution), **env})

    def classify(self, messages, outcome="success", conclusion="failure", **env):
        if messages is not None:
            self.execution.write_text(json.dumps(messages), encoding="utf-8")
        return self.run_step(script("Classify Claude review outcome"),
                             ACTION_OUTCOME=outcome, ACTION_CONCLUSION=conclusion, **env)

    def assert_quota(self, messages, **env):
        run = self.classify(messages, **env)
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("mode=quota\n", self.output.read_text())
        self.assertIn("Claude review skipped", self.summary.read_text())
        self.assertIn("::warning::", run.stdout)
        for label in ("Time", "Turns of the lead", "Tokens in", "Cost at API prices", "Denied tool calls"):
            self.assertIn(label, run.stdout)
            self.assertIn(label, self.summary.read_text())
        self.assertNotIn("claude-review head=", run.stdout + self.summary.read_text())

    def assert_failure(self, messages, **env):
        run = self.classify(messages, **env)
        self.assertNotEqual(0, run.returncode, run.stdout)
        self.assertFalse(self.output.exists())
        summary = self.summary.read_text() if self.summary.exists() else ""
        self.assertNotIn("Claude review skipped", run.stdout + run.stderr + summary)
        self.assertNotIn("::warning::", run.stdout)
        self.assertNotIn("Traceback", run.stderr)

    def test_completed_review(self):
        run = self.classify([result()], conclusion="success")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("mode=review\n", self.output.read_text())
        self.assertFalse(self.summary.exists())

    def test_missing_action_conclusion_stays_uncompleted(self):
        run = self.classify([result()], conclusion="")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("mode=review_failed\n", self.output.read_text())

    def test_terminal_http_429(self):
        self.assert_quota([error(429)])

    def test_sdk_throw_after_terminal_http_429(self):
        self.assert_quota([error(429)], outcome="failure", conclusion="")

    def test_subscription_limit_without_http_status(self):
        self.assert_quota([assistant(error="rate_limit"), error()])

    def test_auth_error(self):
        self.assert_failure([assistant(error="authentication_failed"), error(401)])

    def test_server_error_after_rate_limit(self):
        self.assert_failure([assistant(error="rate_limit"), error(529)])

    def test_previous_rate_limit_recovered(self):
        self.assert_failure([assistant(error="rate_limit"), assistant(), error()])

    def test_subagent_limit_only(self):
        self.assert_failure([{**assistant(error="rate_limit"), "parent_tool_use_id": "subagent"}, error()])

    def test_other_session_limit(self):
        self.assert_failure([{**assistant(error="rate_limit"), "session_id": "other"}, error()])

    def test_aborted_assistant(self):
        self.assert_failure([assistant(error="rate_limit", aborted=True), error()])

    def test_warning_or_rejection_event_alone(self):
        self.assert_failure([{"type": "rate_limit_event", "rate_limit_info": {"status": "rejected"}}, error()])

    def test_user_supplied_rate_limit_prose(self):
        self.assert_failure([assistant(), {**error(), "result": "rate_limit 429"}])

    def test_missing_data(self):
        self.assert_failure(None)

    def test_missing_output_even_with_file(self):
        self.assert_failure([error(429)], EXECUTION_FILE="")

    def test_unexpected_output_path(self):
        self.assert_failure([error(429)], EXECUTION_FILE=str(self.root / "unexpected.json"))

    def test_invalid_json_is_not_logged(self):
        self.execution.write_text("synthetic-private-text", encoding="utf-8")
        run = self.classify(None)
        self.assertNotEqual(0, run.returncode)
        self.assertIn("Claude review execution data could not be read", run.stderr)
        self.assertNotIn("synthetic-private-text", run.stdout + run.stderr)
        self.assertFalse(self.output.exists())

    def test_missing_terminal_result(self):
        self.assert_failure([assistant(error="rate_limit")])

    def test_non_api_failure(self):
        run = self.classify([error(429, subtype="error_during_execution")])
        self.assertNotEqual(0, run.returncode)
        self.assertIn("non-success terminal result", run.stderr)
        self.assertNotIn("::warning::", run.stdout)
        self.assertFalse(self.output.exists())

    def test_cancelled_action(self):
        self.assert_failure([error(429)], outcome="cancelled", conclusion="failure")

    def test_success_result_but_action_failed(self):
        run = self.classify([result()], outcome="failure", conclusion="success")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("mode=review_failed\n", self.output.read_text())

    def test_failed_action_conclusion_with_successful_result(self):
        run = self.classify([result()], outcome="success", conclusion="failure")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("mode=review_failed\n", self.output.read_text())

    def test_action_failure_with_success_conclusion_cannot_soft_pass(self):
        self.assert_failure([error(429)], outcome="failure", conclusion="success")

    def test_assistant_agent_id_rejected(self):
        self.assert_failure([assistant(error="rate_limit", agent_id="subagent"), error()])

    def test_assistant_without_parent_field_rejected(self):
        message = assistant(error="rate_limit")
        del message["parent_tool_use_id"]
        self.assert_failure([message, error()])

    def test_result_requires_session_id(self):
        self.assert_failure([error(429, session_id="")])

    def test_symlink_rejected(self):
        target = self.root / "target.json"
        target.write_text(json.dumps([error(429)]), encoding="utf-8")
        try:
            self.execution.symlink_to(target)
        except OSError:
            self.skipTest("Symlinks unavailable on this system")
        self.assert_failure(None)

    def test_result_followed_by_other_message_is_not_terminal(self):
        self.assert_failure([error(429), assistant()])
        self.assert_failure([result(), assistant()], conclusion="success")

    def test_failed_usage_is_numeric_and_redacted(self):
        run = self.classify([error(500, duration_ms=120000, num_turns=7,
                                   modelUsage={"private model name": {"inputTokens": 1234, "outputTokens": 456}},
                                   total_cost_usd=1.25, permission_denials=[{"secret": "private denial"}],
                                   result="private error text")])
        self.assertNotEqual(0, run.returncode)
        summary = self.summary.read_text()
        for value in ("2.0 min", "1,234", "456", "$1.25", "Denied tool calls"):
            self.assertIn(value, run.stdout)
            self.assertIn(value, summary)
        self.assertNotIn("private ", run.stdout + run.stderr + summary)

    def test_invalid_usage_values_are_not_logged(self):
        run = self.classify([error(429, num_turns="private turn count",
                                   duration_ms="private duration",
                                   modelUsage={"private name": {"inputTokens": "private tokens"}},
                                   total_cost_usd="private cost")])
        self.assertEqual("mode=quota\n", self.output.read_text())
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertIn("Turns of the lead: 0", run.stdout)
        self.assertIn("| Turns of the lead | 0 |", self.summary.read_text())
        self.assertNotIn("private ", run.stdout + run.stderr + self.summary.read_text())

    def test_action_reports_success_but_result_failed(self):
        self.assert_failure([error(429)], conclusion="success")

    def test_missing_structured_review(self):
        self.assert_failure([{**result(), "structured_output": None}], conclusion="success")

    def post(self, complete, returncode, mode="review", findings=()):
        review = result()
        review["structured_output"]["complete"] = complete
        review["structured_output"]["findings"] = list(findings)
        self.execution.write_text(json.dumps([review]), encoding="utf-8")
        (self.root / "review-input").mkdir()
        (self.root / "review-input/pr.diff").write_text("", encoding="utf-8")
        setup = f"""
import json, subprocess
def fake_gh(args, **kwargs):
    assert args[:2] == ["gh", "api"]
    with open("posted.json", "w", encoding="utf-8") as f:
        json.dump(json.loads(kwargs["input"]), f)
    return subprocess.CompletedProcess(args, {returncode})
subprocess.run = fake_gh
"""
        run = self.run_step(setup + script("Post the review"),
                            SCOPE="full", NUMBER="1", HEAD="a" * 40, LAST="", MODE=mode,
                            GITHUB_REPOSITORY="example/example", GITHUB_SERVER_URL="https://github.com",
                            GITHUB_RUN_ID="123", GITHUB_RUN_ATTEMPT="2")
        return run, json.loads((self.root / "posted.json").read_text())

    def test_successful_post_marks_reviewed(self):
        run, posted = self.post(True, 0)
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertTrue(posted["body"].endswith("<!-- claude-review head=" + "a" * 40 + " -->"))
        self.assertIn("No new defect was reported by this attempt", posted["body"])
        self.assertIn("Earlier findings, if any, remain until addressed", posted["body"])
        self.assertNotIn("This is not a completed review.", posted["body"])

    def test_failed_post_is_hard_failure(self):
        run, _ = self.post(True, 1)
        self.assertNotEqual(0, run.returncode)
        self.assertIn("GitHub did not take the review", run.stderr)

    def test_incomplete_post_does_not_mark_reviewed(self):
        run, posted = self.post(False, 0)
        self.assertNotEqual(0, run.returncode)
        self.assertIn("This review is not complete", posted["body"])
        self.assertNotIn("claude-review head=", posted["body"])
        self.assertTrue(posted["body"].endswith("<!-- claude-review incomplete head=" + "a" * 40 + " -->"))
        self.assertIn("This is not a completed review.", posted["body"])

    def test_action_failure_posts_findings_but_stays_red(self):
        finding = dict(path="example.py", line=1, title="Example finding", body="Synthetic finding",
                       verdict="confirmed", protection="none")
        run, posted = self.post(True, 0, "review_failed", findings=[finding])
        self.assertNotEqual(0, run.returncode)
        self.assertIn("action failed", posted["body"])
        self.assertIn("Synthetic finding", posted["body"])
        self.assertTrue(posted["body"].endswith("<!-- claude-review incomplete head=" + "a" * 40 + " -->"))
        self.assertNotIn("claude-review head=", posted["body"])

    def test_quota_posts_fixed_notice_without_marker(self):
        run, posted = self.post(False, 0, "quota")
        self.assertEqual(0, run.returncode, run.stderr)
        self.assertEqual("a" * 40, posted["commit_id"])
        self.assertIn("This attempt did not complete a review of this head", posted["body"])
        self.assertIn("Re-run when usage is available", posted["body"])
        self.assertIn("https://github.com/example/example/actions/runs/123/attempts/2", posted["body"])
        self.assertIn("Earlier findings, if any, remain until addressed", posted["body"])
        self.assertNotIn("This commit was not reviewed", posted["body"])
        self.assertEqual([], posted["comments"])
        self.assertNotIn("<!-- claude-review", posted["body"])

    def test_quota_notice_post_failure_stays_red(self):
        run, _ = self.post(False, 1, "quota")
        self.assertNotEqual(0, run.returncode)
        self.assertIn("GitHub did not take the usage-limit notice", run.stderr)

    def test_review_history_keeps_incomplete_bodies_not_their_heads(self):
        # Run the actual jq filters used in the input step.
        source = script("Write what the review reads")
        collection = re.search(r"jq '(\[add // \[\].*?\])' > \"\$RUNNER_TEMP/reviews.json\"", source, re.S).group(1)
        last = re.search(r"last=\"\$\(jq -r '([^']+)'", source).group(1)
        earlier = "a" * 40
        incomplete = "b" * 40
        payload = [[{"user": {"login": "github-actions[bot]"},
                     "body": f"Completed\n<!-- claude-review head={earlier} -->"},
                    {"user": {"login": "github-actions[bot]"},
                     "body": f"Important minor point\n<!-- claude-review incomplete head={incomplete} -->"},
                    {"user": {"login": "github-actions[bot]"},
                     "body": "Usage limit skipped"},
                    {"user": {"login": "someone"},
                     "body": f"Untrusted review\n<!-- claude-review head={incomplete} -->"}]]
        import shutil
        if not shutil.which("jq"):
            self.skipTest("jq unavailable on this system")
        collected = subprocess.run(["jq", collection], input=json.dumps(payload),
                                   text=True, capture_output=True, check=True).stdout
        self.assertEqual(2, len(json.loads(collected)))
        self.assertIn("Important minor point", collected)
        self.assertNotIn("Untrusted review", collected)
        # The exact filter is bounded by the adjacent shell command.
        previous_filter = source.split("jq -r '.[] | split(", 1)[1].split("' \"$RUNNER_TEMP/reviews.json\" >> review-input/previous.md", 1)[0]
        previous_text = subprocess.run(["jq", "-r", ".[] | split(" + previous_filter], input=collected,
                                       text=True, capture_output=True, check=True).stdout
        self.assertIn("Important minor point", previous_text)
        self.assertNotIn("Untrusted review", previous_text)
        last_head = subprocess.run(["jq", "-r", last], input=collected,
                                   text=True, capture_output=True, check=True).stdout.strip()
        self.assertEqual(earlier, last_head)

    def test_existing_bot_draft_and_unchanged_head_filters(self):
        # Tie each assertion to its own job/step, not another similar step.
        job = WORKFLOW.split("  review:\n", 1)[1].split("    runs-on:", 1)[0]
        self.assertEqual(job.strip(), """if: >-
      github.repository_owner == 'aletheia-works' &&
      github.event.pull_request.draft == false &&
      contains(fromJSON('["JamBalaya56562", "Marukome0743"]'), github.event.pull_request.user.login)""")
        self.assertIn("scope=none", script("Write what the review reads"))
        for name in ("Install Claude Code", "Classify Claude review outcome"):
            step = WORKFLOW.split(f"      - name: {name}\n", 1)[1].split("\n      - ", 1)[0]
            self.assertIn("if: steps.input.outputs.scope != 'none'", step)
        action = WORKFLOW.split("      - uses: anthropics/claude-code-action@", 1)[1].split("\n      - ", 1)[0]
        self.assertIn("id: claude", action)
        self.assertIn("if: steps.input.outputs.scope != 'none'", action)
        self.assertIn("continue-on-error: true", action)
        post = WORKFLOW.split("      - name: Post the review\n", 1)[1]
        self.assertIn("if: steps.classify.outputs.mode != ''", post)
        self.assertEqual(1, WORKFLOW.count("continue-on-error: true"))


if __name__ == "__main__":
    unittest.main()
