import unittest

from companion import _parse_resume_text


class ResumeParserTests(unittest.TestCase):
    def test_parses_experience_header_with_role_company_and_dates(self):
        parsed = _parse_resume_text(
            "Jane Doe\nEXPERIENCE\n"
            "Senior Engineer at Acme Inc 2021 - Present\n"
            "- Built a service used by multiple teams."
        )["profile"]

        self.assertEqual(len(parsed["experience"]), 1)
        role = parsed["experience"][0]
        self.assertEqual(role["role"], "Senior Engineer")
        self.assertEqual(role["company"], "Acme Inc")
        self.assertEqual((role["start"], role["end"]), ("2021", "Present"))
        self.assertEqual(len(role["bullets"]), 1)

    def test_standalone_date_attaches_to_role_instead_of_creating_phantom_role(self):
        parsed = _parse_resume_text(
            "Jane Doe\nEXPERIENCE\n"
            "Software Engineer at Acme Inc\n"
            "Jan 2021 - Present\n"
            "- Built a service used by multiple teams."
        )["profile"]

        self.assertEqual(len(parsed["experience"]), 1)
        role = parsed["experience"][0]
        self.assertEqual(role["role"], "Software Engineer")
        self.assertEqual(role["company"], "Acme Inc")
        self.assertEqual((role["start"], role["end"]), ("Jan 2021", "Present"))
        self.assertEqual(len(role["bullets"]), 1)


if __name__ == "__main__":
    unittest.main()
