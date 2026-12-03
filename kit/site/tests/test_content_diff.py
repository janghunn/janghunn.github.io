import importlib.util
import json
import sys
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'checks' / 'content_diff.py'
SPEC = importlib.util.spec_from_file_location('content_diff', SCRIPT)
content_diff = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = content_diff
SPEC.loader.exec_module(content_diff)


class ContentDiffTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.published = (SCRIPT.parent / 'published-9b8d1a8.html.fixture').read_text(encoding='utf-8')
        cls.expected = json.loads((SCRIPT.parent / 'content-diff-expected.json').read_text(encoding='utf-8'))
        cls.en = (content_diff.ROOT / 'index.html').read_text(encoding='utf-8')
        cls.ko = (content_diff.ROOT / 'ko/index.html').read_text(encoding='utf-8')

    def compare(self, en=None, ko=None, expected=None):
        en_diff, en_problems = content_diff.compare(self.published, self.en if en is None else en, 'en')
        ko_diff, ko_problems = content_diff.compare(self.published, self.ko if ko is None else ko, 'ko')
        _, problems = content_diff.reconcile(en_diff + ko_diff, self.expected if expected is None else expected)
        return en_problems + ko_problems + problems

    def replace(self, original, previous, replacement):
        self.assertIn(previous, original)
        return original.replace(previous, replacement, 1)

    def test_generated_pages_preserve_the_published_records(self):
        self.assertEqual(self.compare(), [])

    def test_removed_fact_fails(self):
        modified = self.replace(self.en, 'Asian Conference on Computer Vision (ACCV), 2026 · Accepted',
                                'Asian Conference on Computer Vision (ACCV), 2026')
        self.assertTrue(any('publications[1] missing:' in message and 'Accepted' in message
                            for message in self.compare(en=modified)))

    def test_unchanged_location_in_other_records_cannot_cover_a_removed_fact(self):
        start = self.en.index('id="experience"')
        location = 'Daejeon, South Korea'
        modified = self.en[:start] + self.replace(self.en[start:], location, '')
        self.assertGreaterEqual(modified.count(location), 2)
        self.assertIn('en experience[1] missing: ' + location, self.compare(en=modified))

    def test_swapped_paper_links_fail_in_both_publication_records(self):
        first = 'https://arxiv.org/abs/2611.26045'
        second = 'https://doi.org/10.1145/3592108'
        modified = self.replace(self.en, first, 'TEMPORARY')
        modified = self.replace(modified, second, first)
        modified = self.replace(modified, 'TEMPORARY', second)
        problems = self.compare(en=modified)
        self.assertIn(f'en publications[1] link-missing: {first} [Paper]', problems)
        self.assertIn(f'en publications[2] link-missing: {second} [Paper]', problems)

    def test_link_order_within_one_publication_matters(self):
        first = 'https://arxiv.org/abs/2611.26045'
        second = 'https://janghunn.github.io/pavesplat/'
        start = self.en.index('<a href="' + first)
        middle = self.en.index('<a href="' + second)
        end = self.en.index('</a>', middle) + len('</a>')
        modified = self.en[:start] + self.en[middle:end] + self.en[start:middle] + self.en[end:]
        self.assertTrue(any('publications[1] link-' in message for message in self.compare(en=modified)))

    def test_hidden_fact_fails_in_korean(self):
        modified = self.replace(self.ko, '자유 시점 렌더링</li>', '<span hidden>자유 시점 렌더링</span></li>')
        self.assertIn('ko about[0] missing: 자유 시점 렌더링', self.compare(ko=modified))

    def test_new_duplicate_fact_fails(self):
        modified = self.replace(self.en, 'Feed-forward 3DGS</li>', 'Feed-forward 3DGS</li><li>Feed-forward 3DGS</li>')
        self.assertIn('en about[0] added: Feed-forward 3DGS', self.compare(en=modified))

    def test_all_anchor_ids_are_unique_including_hidden_duplicates(self):
        modified = self.replace(self.en, '</main>', '<div hidden id="about"></div></main>')
        self.assertIn('en: Expected one visible <section id="about">, found 2 matching IDs', self.compare(en=modified))

    def test_stale_allowlist_entry_fails(self):
        options = [*self.expected, {'lang': 'en', 'kind': 'added', 'text': 'Absent', 'reason': 'Fixture'}]
        self.assertIn('en stale expected added: Absent (Fixture)', self.compare(expected=options))

    def test_malformed_html_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'Unexpected closing tag'):
            self.compare(en=self.replace(self.en, '</h1>', '</h2>'))


if __name__ == '__main__':
    unittest.main()
