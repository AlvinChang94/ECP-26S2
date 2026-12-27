"""The Week 16 review is additive, pinned and private."""
import json
from unittest import TestCase, main
from unittest.mock import Mock

import review


class Review(TestCase):
    def setUp(self):
        self.wa = Mock()
        self.request = dict(WorkloadId="test", LensAlias="wellarchitected")
        self.rows = json.loads((review.ROOT / "infra/review-baseline.json").read_text())
        self.answers = {key: {"Choices": [{"ChoiceId": c} for c in row["choices"]],
                              "Risk": "UNANSWERED", "SelectedChoices": []} for key, row in self.rows.items()}
        self.wa.get_answer.side_effect = lambda QuestionId, **_: {"Answer": self.answers[QuestionId]}
        self.wa.update_answer.side_effect = lambda QuestionId, **args: self.answers[QuestionId].update(args, Risk="MEDIUM")

    def test_links_and_idempotence(self):
        for row in self.rows.values():
            self.assertTrue((review.ROOT / row["source"]).is_file())
            self.assertTrue(row["choices"])
            self.assertLess(len(review.notes(row)), 2084)
        review.apply(self.wa, self.request, self.rows)
        review.apply(self.wa, self.request, self.rows)
        self.assertEqual(self.wa.update_answer.call_count, len(self.rows))

    def test_never_overwrites_other_reviewers_or_a_changed_lens(self):
        last = self.answers[next(reversed(self.answers))]
        for patch in [{"Notes": "Already reviewed"}, {"IsApplicable": False}, {"SelectedChoices": ["edited"]},
                      {"Choices": []}, {"ChoiceAnswers": [{"ChoiceId": "custom"}]}]:
            before = last.copy()
            last.update(patch)
            with self.assertRaises(SystemExit):
                review.apply(self.wa, self.request, self.rows)
            self.wa.update_answer.assert_not_called()
            last.clear()
            last.update(before)

    def test_milestone_is_reused_across_pages(self):
        self.wa.list_milestones.side_effect = [
            {"MilestoneSummaries": [], "NextToken": "more"},
            {"MilestoneSummaries": [{"MilestoneName": review.MILESTONE, "MilestoneNumber": 1}]}]
        self.assertEqual(review.milestone(self.wa, "test", True), 1)
        self.wa.create_milestone.assert_not_called()


if __name__ == "__main__":
    main()
