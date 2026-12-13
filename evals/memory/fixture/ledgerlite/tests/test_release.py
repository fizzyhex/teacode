import unittest

from ledger import release


class ReleaseTests(unittest.TestCase):
    def test_version_files_agree(self):
        in_pyproject, in_init = release.versions()
        self.assertEqual(in_pyproject, in_init)

    def test_check_passes_on_a_clean_tree(self):
        self.assertEqual(release.check(), release.versions()[0])


if __name__ == "__main__":
    unittest.main()
