import unittest
from unittest.mock import patch

import companion
from companion import _parse_resume_text, create_app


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


class CompanionApiTests(unittest.TestCase):
    def setUp(self):
        self.app = create_app()
        self.app.config["TESTING"] = True
        self.client = self.app.test_client()

    def test_health_endpoints_and_extension_cors(self):
        response = self.client.get(
            "/api/health",
            headers={"Origin": "chrome-extension://applypilot-test"},
        )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["status"], "ok")
        self.assertEqual(
            response.headers["Access-Control-Allow-Origin"],
            "chrome-extension://applypilot-test",
        )
        self.assertEqual(self.client.get("/health").get_json()["status"], "ok")

    def test_jsonl_routes_append_to_the_matching_store(self):
        with patch("companion._append_jsonl") as append:
            harvest = self.client.post("/harvest", json={"title": "Engineer"})
            application = self.client.post("/application", json={"position": "Engineer"})

        self.assertEqual(harvest.status_code, 200)
        self.assertEqual(application.status_code, 200)
        self.assertEqual(append.call_args_list[0].args[0], companion.HARVEST_FILE)
        self.assertEqual(append.call_args_list[1].args[0], companion.APPLICATION_FILE)

    def test_resume_parse_endpoint_returns_structured_profile(self):
        response = self.client.post(
            "/api/resume/parse",
            json={"text": "Jane Doe\nEXPERIENCE\nEngineer at Acme 2022 - Present"},
            headers={"Origin": "chrome-extension://applypilot-test"},
        )

        self.assertEqual(response.status_code, 200)
        profile = response.get_json()["profile"]
        self.assertEqual(profile["basics"]["name"], "Jane Doe")
        self.assertEqual(profile["experience"][0]["company"], "Acme")

    def test_rejects_untrusted_origins_and_oversized_payloads(self):
        denied = self.client.post(
            "/harvest",
            json={"title": "ignored"},
            headers={"Origin": "https://example.org"},
        )
        self.assertEqual(denied.status_code, 403)

        oversized = self.client.post(
            "/api/resume/parse",
            data=b"x" * (4 * 1024 * 1024 + 1),
            content_type="application/json",
        )
        self.assertEqual(oversized.status_code, 413)
        self.assertIn("error", oversized.get_json())

    def test_status_page_escapes_saved_job_content(self):
        malicious_record = [{
            "title": "<script>alert(1)</script>",
            "url": 'javascript:alert("x")',
            "received_at": "now",
        }]
        with patch("companion._read_jsonl", return_value=malicious_record):
            response = self.client.get("/")

        self.assertEqual(response.status_code, 200)
        page = response.get_data(as_text=True)
        self.assertIn("&lt;script&gt;", page)
        self.assertNotIn("<script>", page)
        self.assertNotIn('href="javascript:', page)


if __name__ == "__main__":
    unittest.main()
