"""Review the Week 16 evidence against an isolated AWS Well-Architected workload."""
import argparse
import json
from pathlib import Path
import uuid

import boto3
from botocore.config import Config

ROOT = Path(__file__).resolve().parents[1]
REGION = "ap-southeast-1"
MILESTONE = "Week 16 evidence baseline"
PILLARS = {
    "operationalExcellence": "Operational excellence", "security": "Security",
    "reliability": "Reliability", "performance": "Performance efficiency",
    "costOptimization": "Cost optimization", "sustainability": "Sustainability",
}


def notes(row):
    return f"{row['evidence']} {row['owner']} (Week {row['week']}) — {row['action']} Evidence in {row['source']}."


def pages(method, key, **args):
    while True:
        result = method(**args)
        yield from result[key]
        if not result.get("NextToken"):
            break
        args["NextToken"] = result["NextToken"]


def plan(wa, request, rows):
    pending = {}
    for question, row in rows.items():
        answer = wa.get_answer(**request, QuestionId=question)["Answer"]
        selected = set(row["choices"])
        if not selected or not selected <= {c["ChoiceId"] for c in answer["Choices"]}:
            raise SystemExit(f"Review AWS lens changes for {question}.")
        if not answer.get("IsApplicable", True):
            raise SystemExit(f"Preserving existing non-applicable answer for {question}.")
        if selected == set(answer.get("SelectedChoices", [])) and notes(row) == answer.get("Notes"):
            continue
        if (answer["Risk"] != "UNANSWERED" or answer.get("SelectedChoices") or answer.get("Notes")
                or answer.get("ChoiceAnswers")):
            raise SystemExit(f"Preserving existing reviewer input for {question}.")
        pending[question] = row
    return pending


def apply(wa, request, rows):
    pending = plan(wa, request, rows)
    for question, row in pending.items():
        # Read again to avoid overwriting a change made while checking the lens.
        if plan(wa, request, {question: row}):
            wa.update_answer(**request, QuestionId=question, SelectedChoices=row["choices"],
                             Notes=notes(row), IsApplicable=True)
    if pending and plan(wa, request, rows):
        raise SystemExit("Review answers did not persist.")
    print("Verified answers", len(rows), "new", len(pending))


def milestone(wa, workload, create=False):
    for item in pages(wa.list_milestones, "MilestoneSummaries", WorkloadId=workload):
        if item["MilestoneName"] == MILESTONE:
            return item["MilestoneNumber"]
    if create:
        token = uuid.uuid5(uuid.NAMESPACE_URL, workload + MILESTONE).hex
        return wa.create_milestone(WorkloadId=workload, MilestoneName=MILESTONE,
                                   ClientRequestToken=token)["MilestoneNumber"]


def report(wa, request, rows, number):
    snapshot = dict(request, MilestoneNumber=number)
    if plan(wa, snapshot, rows):
        raise SystemExit("The archived review does not match the evidence file.")
    answers = list(pages(wa.list_answers, "AnswerSummaries", **snapshot, MaxResults=50))
    review = wa.get_lens_review(**snapshot)["LensReview"]
    counts = review["RiskCounts"]
    if sum(counts.values()) != len(answers) or len(answers) - counts["UNANSWERED"] != len(rows):
        raise SystemExit("Unexpected review scope. Check the workload before exporting.")
    lines = [
        "# Week 16 AWS Well-Architected review", "",
        f"Singapore · Preproduction · AWS Well-Architected Framework · Milestone {number} · {MILESTONE}", "",
        f"Assessed **{len(rows)} of {len(answers)}** questions across six pillars. AWS reported "
        f"**{counts['HIGH']} high** and **{counts['MEDIUM']} medium** risks. "
        f"AWS flagged no risk for {counts['NONE']} of the answers. The other {counts['UNANSWERED']} questions remain unanswered.", "",
        "This is a partial self-assessment of the [rehearsed environment](WEEK16.md). "
        "An unanswered question is still open. The owners and deadlines below are proposed follow-up work. "
        "The [review tool](https://aws.amazon.com/well-architected-tool/faqs/) identifies risks. This review is not a certification.", "",
        "Use the [runbook](AWS_DEPLOY.md) to reproduce the private snapshot. Keep later reviews separate from this baseline.",
    ]
    for pillar, title in PILLARS.items():
        group = [a for a in answers if a["PillarId"] == pillar]
        lines.extend(["", f"## {title}", "", f"{sum(a['QuestionId'] in rows for a in group)} of {len(group)} reviewed.",
                      "", "| AWS risk | Evidence | Follow-up |", "| --- | --- | --- |"])
        for answer in sorted(group, key=lambda a: (a["Risk"], a["QuestionId"])):
            key = answer["QuestionId"]
            if key in rows:
                row = rows[key]
                lines.append(f"| {answer['Risk'].title()} | [`{key}`](../{row['source']}) · {row['evidence']} "
                             f"| **{row['owner']} · W{row['week']}** {row['action']} |")
    (ROOT / "docs" / "WELL_ARCHITECTED.md").write_text("\n".join(lines) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stack", default="orderflow")
    parser.add_argument("--apply", action="store_true", help="Fill only blank answers on a fresh workload")
    parser.add_argument("--milestone", action="store_true", help="Save or verify the Week 16 snapshot")
    parser.add_argument("--report", action="store_true", help="Export the verified snapshot to docs")
    args = parser.parse_args()
    name = args.stack + "-review"
    cf = boto3.client("cloudformation", region_name=REGION)
    stack = cf.describe_stacks(StackName=name)["Stacks"][0]
    workload = next(o["OutputValue"] for o in stack["Outputs"] if o["OutputKey"] == "WorkloadId")
    wa = boto3.client("wellarchitected", region_name=REGION, config=Config(retries={"mode": "adaptive", "max_attempts": 8}))
    actual = wa.get_workload(WorkloadId=workload)["Workload"]
    if (actual["WorkloadName"] != name + " assessment" or actual["Environment"] != "PREPRODUCTION"
            or actual["AwsRegions"] != [REGION]):
        raise SystemExit("Refusing to use a different workload.")
    request = dict(WorkloadId=workload, LensAlias="wellarchitected")
    rows = json.loads(Path(__file__).with_name("review-baseline.json").read_text())
    number = milestone(wa, workload)
    if number:
        print("Review already archived. Leaving current answers untouched.")
    elif args.apply:
        apply(wa, request, rows)
        if args.milestone:
            number = milestone(wa, workload, create=True)
    else:
        print("Blank answers in scope", len(plan(wa, request, rows)))
    if number:
        print("Verified milestone", number, wa.get_lens_review(**request, MilestoneNumber=number)["LensReview"]["RiskCounts"])
    if args.report:
        if not number:
            raise SystemExit("Create the milestone with --apply --milestone first.")
        report(wa, request, rows, number)


if __name__ == "__main__":
    main()
