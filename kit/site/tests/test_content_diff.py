import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'checks' / 'content_diff.py'
SPEC = importlib.util.spec_from_file_location('content_diff', SCRIPT)
content_diff = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = content_diff
SPEC.loader.exec_module(content_diff)


CVF = 'https://openaccess.thecvf.com/content/ACCV2026/html/Kim_PaveSplat_Resolution-Robust_Feed-Forward_Gaussian_Splatting_with_Residually_Corrected_Surface-Aligned_Covariances_ACCV_2026_paper.html'
ARXIV = 'https://arxiv.org/abs/2611.26045'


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
        venue = 'Asian Conference on Computer Vision (ACCV), 2026, pp. 802–817'
        modified = self.replace(self.en, venue, '')
        self.assertIn('en publications[1] missing: Asian Conference on Computer Vision (ACCV), 2026',
                      self.compare(en=modified))

    def test_pavesplat_links_in_order(self):
        for lang, html, paper, project, code, weights in (
            ('en', self.en, 'Paper', 'Project', 'Code', 'Model weights'),
            ('ko', self.ko, '논문', '프로젝트', '코드', '모델 가중치'),
        ):
            with self.subTest(lang=lang):
                records, _, _ = content_diff.Page(html, lang).records()
                self.assertEqual(records['publications'][1].links, [
                    (CVF, paper),
                    (ARXIV, 'arXiv'),
                    ('https://janghunn.github.io/pavesplat/', project),
                    ('https://github.com/janghunn/pavesplat', code),
                    ('https://huggingface.co/janghunn/pavesplat', weights),
                ])

    def test_wrong_pavesplat_links_and_venue_fail(self):
        for lang, html, pages, accepted in (
            ('en', self.en, ', pp. 802–817', ' · Accepted'),
            ('ko', self.ko, ', 802–817쪽', ' · 게재 승인'),
        ):
            for original, wrong in ((CVF, CVF + 'x'), (ARXIV, ARXIV + '0'),
                                    (pages, pages.replace('817', '818')), (pages, accepted)):
                with self.subTest(lang=lang, wrong=wrong):
                    modified = self.replace(html, original, wrong)
                    problems = self.compare(**{lang: modified})
                    self.assertTrue(any('publications[1]' in message for message in problems), problems)

    def test_unchanged_location_in_other_records_cannot_cover_a_removed_fact(self):
        start = self.en.index('id="experience"')
        location = 'Daejeon, South Korea'
        modified = self.en[:start] + self.replace(self.en[start:], location, '')
        self.assertGreaterEqual(modified.count(location), 2)
        self.assertIn('en experience[1] missing: ' + location, self.compare(en=modified))

    def test_pearl_abyss_experience(self):
        for lang, html, title, role, programme, place in (
            ('en', self.en, 'Pearl Abyss', 'Game Engine Graphics Team · Research Intern',
             '2023 Tech Internship', 'Gwacheon, South Korea'),
            ('ko', self.ko, '펄어비스 (Pearl Abyss)', '게임 엔진 그래픽스 팀 · 연구 인턴',
             '2023 테크 인턴십', '과천'),
        ):
            date = '2023.10 – 2023.12'
            with self.subTest(lang=lang):
                records, _, _ = content_diff.Page(html, lang).records()
                entries = records['experience'][1:]
                self.assertEqual(len(entries), 3)
                self.assertEqual(entries[2].text, [title, f'{date} · {role}', programme, place])
            for fact in (date, title, role, programme, place):
                with self.subTest(lang=lang, fact=fact):
                    modified = self.replace(html, fact, 'wrong')
                    problems = self.compare(**{lang: modified})
                    self.assertTrue(any('experience[3]' in message for message in problems), problems)

    def test_removed_and_extra_experience_entries_fail(self):
        for lang, html in (('en', self.en), ('ko', self.ko)):
            start = html.index('id="experience"')
            kisti = html.rindex('<li', start, html.index('KISTI', start))
            pearl = html.index('<li', kisti + 1)
            end = html.index('</li>', pearl) + len('</li>')
            with self.subTest(lang=lang, removed='Pearl Abyss'):
                problems = self.compare(**{lang: html[:pearl] + html[end:]})
                self.assertTrue(any('experience[3]' in message for message in problems), problems)
            with self.subTest(lang=lang, removed='KISTI'):
                problems = self.compare(**{lang: html[:kisti] + html[pearl:]})
                self.assertTrue(any('experience[2] missing:' in message for message in problems), problems)
            with self.subTest(lang=lang, removed='both'):
                problems = self.compare(**{lang: html[:kisti] + html[end:]})
                self.assertIn(f'{lang} experience: record count 3 → 2', problems)
            for extra, problem in (
                ('<li>Other</li>', 'experience[4] added: Other'),
                (html[pearl:end], 'experience[4] added:'),
                ('<li></li>', 'experience: record count 3 → 5'),
                ('<li><a href="/extra">Other</a></li>', 'experience[4] link-added: /extra [Other]'),
            ):
                with self.subTest(lang=lang, extra=extra):
                    problems = self.compare(**{lang: html[:end] + extra + html[end:]})
                    self.assertTrue(any(problem in message for message in problems), problems)

    def test_swapped_paper_links_fail_in_both_publication_records(self):
        first = CVF
        second = 'https://doi.org/10.1145/3592108'
        modified = self.replace(self.en, first, 'TEMPORARY')
        modified = self.replace(modified, second, first)
        modified = self.replace(modified, 'TEMPORARY', second)
        problems = self.compare(en=modified)
        self.assertIn(f'en publications[2] link-added: {first} [Paper]', problems)
        self.assertIn(f'en publications[1] link-added: {second} [Paper]', problems)
        self.assertIn(f'en publications[2] link-missing: {second} [Paper]', problems)

    def test_link_order_within_one_publication_matters(self):
        first = 'https://janghunn.github.io/pavesplat/'
        second = 'https://github.com/janghunn/pavesplat'
        start = self.en.index('<a href="' + first)
        middle = self.en.index('<a href="' + second)
        end = self.en.index('</a>', middle) + len('</a>')
        modified = self.en[:start] + self.en[middle:end] + self.en[start:middle] + self.en[end:]
        self.assertTrue(any('publications[1] link-' in message for message in self.compare(en=modified)))

    def test_hidden_fact_fails_in_korean(self):
        modified = self.replace(self.ko, '자유 시점 렌더링</li>', '<span hidden>자유 시점 렌더링</span></li>')
        self.assertIn('ko about[0] missing: 자유 시점 렌더링', self.compare(ko=modified))

    def test_allowlist_cannot_mask_missing_copyright(self):
        en = self.replace(self.en, '<p>© 2026 Janghun Kim</p>', '')
        ko = self.replace(self.ko, '<p>© 2026 김장훈</p>', '')
        problems = self.compare(en=en, ko=ko)
        self.assertIn('en footer[0] missing: © 2026 Janghun Kim', problems)
        self.assertIn('ko footer[0] missing: © 2026 김장훈', problems)

    def test_static_gate_rejects_facts_hidden_by_styles_classes_or_aria(self):
        fact = 'Feed-forward 3DGS'
        for attr in ('style="display:none"', 'style="color: red; VISIBILITY : hidden !important"',
                     'class="hidden"', 'class="invisible"', 'class="sr-only"', 'aria-hidden="true"'):
            with self.subTest(attr=attr):
                hidden = self.replace(self.en, fact + '</li>', f'<span {attr}>{fact}</span></li>')
                self.assertIn('en about[0] missing: ' + fact, self.compare(en=hidden))
        for variant in ('md:hidden', 'sr-only focus:not-sr-only'):
            with self.subTest(variant=variant):
                page = self.replace(self.en, fact + '</li>', f'<span class="{variant}">{fact}</span></li>')
                self.assertEqual(self.compare(en=page), [])

    def test_segments_export_contains_page_text_without_accessibility_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / 'segments.json'
            subprocess.run([sys.executable, '-B', str(SCRIPT), '--segments', str(destination)],
                           check=True, capture_output=True)
            segments = json.loads(destination.read_text(encoding='utf-8'))
        self.assertEqual(set(segments), {'en', 'ko'})
        en, ko = ({record['selector']: record for record in segments[lang]} for lang in ('en', 'ko'))
        self.assertEqual(en['footer']['segments']['© 2026 Janghun Kim'], 1)
        self.assertEqual(ko['footer']['segments']['© 2026 김장훈'], 1)
        self.assertEqual(en['#about']['segments']['Feed-forward 3DGS'], 1)
        self.assertEqual(ko['#about']['segments']['자유 시점 렌더링'], 1)
        self.assertNotIn('Research interests', en['#about']['segments'])
        self.assertNotIn('연구 관심사', ko['#about']['segments'])
        self.assertEqual(en['#publications']['links'], [])
        self.assertTrue(en['#publications']['excludeEntries'])
        first = en['#publications > ul > li:nth-of-type(1)']
        self.assertEqual(first['segments']['Paper'], 1)
        self.assertIn([CVF, 'Paper'], first['links'])
        self.assertIn([ARXIV, 'arXiv'], first['links'])

    def test_segments_export_exclusively_creates_output(self):
        with tempfile.TemporaryDirectory() as directory:
            destination = Path(directory) / 'segments.json'
            destination.write_text('existing', encoding='utf-8')
            failed = subprocess.run([sys.executable, '-B', str(SCRIPT), '--segments', str(destination)],
                                    capture_output=True, text=True)
            self.assertEqual(failed.returncode, 1, failed.stderr)
            self.assertIn('File exists', failed.stderr)
            self.assertEqual(destination.read_text(encoding='utf-8'), 'existing')

    def test_segments_export_refuses_protected_paths_and_symlink_aliases(self):
        with tempfile.TemporaryDirectory() as directory:
            temporary = Path(directory)
            root = temporary / 'site'
            protected = [root / path for path in ('kit/site/checks', 'ko', '_astro', 'fonts', 'kit/paper-kit')]
            for path in protected:
                path.mkdir(parents=True)
            alias = temporary / 'alias'
            alias.symlink_to(protected[0], target_is_directory=True)
            destinations = [root / 'index.html', *(path / 'probe.json' for path in protected), alias / 'probe.json']
            with patch.object(content_diff, 'ROOT', root):
                for destination in destinations:
                    with self.subTest(destination=destination):
                        with self.assertRaisesRegex(ValueError, 'Refusing --segments'):
                            content_diff.write_segments(destination, {'en': self.en})
                        self.assertFalse(destination.exists())

    def test_segments_export_removes_temporary_file_on_publish_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            parent = Path(directory)
            destination = parent / 'segments.json'
            destination.mkdir()
            marker = destination / 'keep.txt'
            marker.write_text('existing', encoding='utf-8')
            failed = subprocess.run([sys.executable, '-B', str(SCRIPT), '--segments', str(destination)],
                                    capture_output=True, text=True)
            self.assertEqual(failed.returncode, 1, failed.stderr)
            self.assertIn('CONTENT-DIFF: FAIL', failed.stderr)
            self.assertEqual(set(parent.iterdir()), {destination})
            self.assertEqual(marker.read_text(encoding='utf-8'), 'existing')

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
