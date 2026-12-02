import unittest
from unittest.mock import MagicMock, patch

from ci.auto_security_update import (
    fetch_latest_ga_pypi_version,
    fetch_latest_ga_python_tag,
    is_ga_version,
    update_dockerfile,
    update_requirements,
)


class TestAutoSecurityUpdate(unittest.TestCase):
    def test_is_ga_version_rejects_prereleases(self):
        self.assertTrue(is_ga_version("3.13.18"))
        self.assertTrue(is_ga_version("2026.11.20"))
        self.assertFalse(is_ga_version("3.15.0a6"))
        self.assertFalse(is_ga_version("3.15.0rc3"))
        self.assertFalse(is_ga_version("3.16.0b1"))
        self.assertFalse(is_ga_version("1.0.0.dev1"))

    @patch("ci.auto_security_update.requests.get")
    def test_fetch_latest_ga_python_tag_skips_prereleases(self, mock_get):
        mock_resp = MagicMock()
        mock_resp.json.return_value = {
            "results": [
                {"name": "3.13.18-alpine3.23"},
                {"name": "3.13.19a1-alpine3.23"},
                {"name": "3.13.19rc1-alpine3.23"},
                {"name": "3.13.16-alpine3.23"},
            ]
        }
        mock_get.return_value = mock_resp

        tag = fetch_latest_ga_python_tag("3.13", "3.23")
        self.assertEqual(tag, "3.13.18-alpine3.23")

    @patch("ci.auto_security_update.requests.get")
    def test_fetch_latest_ga_pypi_version_skips_prereleases_and_yanked(self, mock_get):
        mock_resp = MagicMock()
        mock_resp.json.return_value = {
            "info": {"version": "5.2.0rc1"},
            "releases": {
                "5.1.0": [{"yanked": False}],
                "5.2.0a1": [{"yanked": False}],
                "5.2.0": [{"yanked": True}],
            },
        }
        mock_get.return_value = mock_resp

        ver = fetch_latest_ga_pypi_version("paramiko")
        self.assertEqual(ver, "5.1.0")

    def test_update_dockerfile_and_requirements(self):
        df = (
            "FROM python:3.13.16-alpine3.23\n"
            "RUN apk add --no-cache gnutls=3.8.13-r0 expat=2.8.5-r0\n"
            'RUN pip install --no-cache-dir --upgrade "pip==26.2.0"\n'
        )
        new_df, df_changes = update_dockerfile(
            df,
            latest_python_tag="3.13.18-alpine3.23",
            apk_versions={"gnutls": "3.8.14-r0", "expat": "2.11.0-r0"},
            latest_pip="26.3",
        )
        self.assertIn("FROM python:3.13.18-alpine3.23", new_df)
        self.assertIn("gnutls=3.8.14-r0", new_df)
        self.assertIn("expat=2.11.0-r0", new_df)
        self.assertIn('"pip==26.3"', new_df)
        self.assertEqual(len(df_changes), 4)

        req = "Flask==3.1.3\nparamiko==4.0.0\ncertifi==2026.7.22\n"
        new_req, req_changes = update_requirements(
            req,
            {"Flask": "3.1.3", "paramiko": "5.1.0", "certifi": "2026.11.20"},
        )
        self.assertIn("Flask==3.1.3\n", new_req)
        self.assertIn("paramiko==5.1.0\n", new_req)
        self.assertIn("certifi==2026.11.20\n", new_req)
        self.assertEqual(len(req_changes), 2)


if __name__ == "__main__":
    unittest.main()
