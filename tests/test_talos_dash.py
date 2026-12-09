"""Offline dashboard serialization and engine-selection contracts."""

import csv
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from sandbox.vendor import talos_dash as td
from sandbox.vendor.charts.index_examples import build


class DashboardTests(unittest.TestCase):
    def test_full_options_and_explicit_callbacks(self):
        option = {
            "series": [{"type": "custom", "renderItem": td.js("function() { return null; }")}],
            "matrix": {"x": {"data": ["A"]}},
        }
        spec = td.echarts(option)
        encoded = td._js(spec)
        self.assertIn('"renderItem":(function()', encoded)
        self.assertEqual(spec["option"], option)

    def test_data_is_not_executable(self):
        data = {"label": "</script><script>alert(1)</script>", "value": "function(){}"}
        encoded = td._js(data)
        self.assertNotIn("</script>", encoded)
        self.assertIn('"function(){}"', encoded)

    def test_bad_payloads_fail_before_render(self):
        for option in ({"x": float("nan")}, {"x": float("inf")}, {"x": object()}):
            with self.subTest(option=option), self.assertRaises((ValueError, TypeError)):
                td.echarts(option)
        with self.assertRaises(ValueError):
            td.echarts({}, setup="function(){}")
        with self.assertRaises(ValueError):
            td.echarts({}, extensions=["missing-plugin"])

    def test_engine_selection_and_offline_extensions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("legacy.js", "echarts.min.js", "echarts-gl.min.js", "adapter.js"):
                (root / name).write_text(f"/* {name} */", encoding="utf-8")
            with patch.multiple(
                td,
                VENDOR=root,
                BUNDLE=root / "legacy.js",
                ECHARTS_BUNDLE=root / "echarts.min.js",
                ECHARTS_ADAPTER=root / "adapter.js",
            ):
                native = td.chart("n", "Native", td.echarts({"series": []}))
                html = td.render("Demo", [native])
                self.assertIn("/* echarts.min.js */", html)
                self.assertNotIn("/* legacy.js */", html)
                self.assertNotIn('src="http', html)
                legacy = td.chart("l", "Legacy", td.bar(["A"], [1]))
                mixed = td.render("Demo", [native, legacy])
                self.assertIn("/* legacy.js */", mixed)
                self.assertIn("/* echarts.min.js */", mixed)
                gl = td.chart("g", "GL", td.echarts({}, extensions=["echarts-gl"]))
                self.assertIn("/* echarts-gl.min.js */", td.render("GL", [gl]))
                (root / "echarts.min.js").unlink()
                with self.assertRaises(FileNotFoundError):
                    td.render("Missing", [native])
                self.assertIn("/* legacy.js */", td.render("Old", [legacy]))

    def test_legacy_validation_remains_strict(self):
        with self.assertRaises(ValueError):
            td.check_spec("old", {**td.bar(["A"], [1]), "visualMap": {}})

    def test_custom_layout_slots_are_complete_and_unique(self):
        native = td.chart("trend", "Trend", td.echarts({}), height=None)
        for layout in ("<div>No chart</div>", "{{chart:other}}", "{{chart:trend}}{{chart:trend}}"):
            with self.subTest(layout=layout), self.assertRaisesRegex(ValueError, "exactly once"):
                td.render("Custom", [native], layout_html=layout)
        # The message names the mismatch instead of leaving the author to diff lists.
        with self.assertRaisesRegex(
            ValueError, r"missing in layout_html: \{\{chart:trend\}\}.*no chart with this id: other"
        ):
            td.render("Custom", [native], layout_html="{{chart:other}}")
        with self.assertRaisesRegex(ValueError, "placed more than once: trend"):
            td.render("Custom", [native], layout_html="{{chart:trend}}{{chart:trend}}")
        with self.assertRaisesRegex(ValueError, "height=None"):
            td.render("Missing CSS layout", [native])

    def test_formats_and_export_are_opt_in_for_existing_dashboards(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for filename in ("echarts.min.js", "html-to-image.js"):
                (root / filename).write_text(f"/* {filename} */", encoding="utf-8")
            with patch.multiple(td, VENDOR=root, ECHARTS_BUNDLE=root / "echarts.min.js"):
                chart = td.chart("trend", "Trend", td.echarts({}), height=None)
                html = td.render(
                    "Design",
                    [chart],
                    layout_html="<h1>Story</h1>{{chart:trend}}",
                    css="#td-artboard{padding:48px}",
                    page_format="A4",
                    download_png=True,
                )
                self.assertIn('<h1>Story</h1><div class="chart"', html)
                self.assertNotIn('<section class="card', html)
                self.assertIn('"size":[794,1123,2480,3508]', html)
                self.assertNotIn('id="td-save-png"', html)
                self.assertNotIn('id="td-save-html"', html)
                self.assertNotIn('id="td-downloads"', html)
                self.assertNotIn("{{chart:", html)
                old = td.render("Existing", [])
                self.assertNotIn('id="td-save-png"', old)
                self.assertNotIn("/* html-to-image.js */", old)
        with self.assertRaisesRegex(ValueError, "page_format"):
            td.render("Unknown", [], page_format="poster")

    def test_duplicate_chart_ids_rejected(self):
        chart = td.chart("same", "Same", td.echarts({}))
        with self.assertRaisesRegex(ValueError, "distinct"):
            td.render("Duplicate", [chart, chart])

    def test_v2_requires_authored_composition(self):
        with self.assertRaises(TypeError):
            td.compose("unused.html", "No layout", [])
        with self.assertRaisesRegex(ValueError, "authored"):
            td.compose("unused.html", "No layout", [], layout_html="", css="")
        with patch.object(td, "dashboard", return_value="composed.html") as render:
            story = '<h1>Story</h1><ul class="insights"><li>a</li><li>b</li><li>c</li></ul>'
            self.assertEqual(
                td.compose("composed.html", "Story", [], layout_html=story, css="h1{color:navy}"),
                "composed.html",
            )
            self.assertTrue(render.call_args.kwargs["download_png"])
            self.assertEqual(render.call_args.kwargs["layout_html"], story)
            self.assertEqual(render.call_args.kwargs["brand"], "talos")

    def test_composed_pages_skip_legacy_layout_css(self):
        self.assertIn(".kpi{", td._css())
        composed = td._css("macs", legacy=False)
        for selector in (".kpi{", "header{", "h1{", ".sub{", ".card{"):
            self.assertNotIn(selector, composed)
        self.assertIn(".chart{", composed)

    def test_brand_embeds_font_logo_and_palette(self):
        css = td._css("macs")
        self.assertIn("data:font/woff2;base64,", css)
        self.assertIn("--td-s1:#0785c0", css)
        self.assertIn("--td-brand:macs", css)
        self.assertNotIn("--td-brand", td._css())
        logo = td.brand_logo("macs")
        self.assertTrue(logo.startswith('<svg class="brand-logo"'))
        self.assertIn("brand-logo-accent", logo)
        with self.assertRaisesRegex(ValueError, "needs a brand"):
            td.render("Logo", [], layout_html="{{brand:logo}}", css="x{}")
        with self.assertRaisesRegex(ValueError, "Unknown brand"):
            td.render("Logo", [], brand="acme")

    def test_neutral_theme_has_no_font_file_and_its_own_logo(self):
        css = td._css("talos")
        self.assertNotIn("@font-face", css)
        self.assertIn("--td-brand:talos", css)
        self.assertIn("--brand-blue:#2a78d6", css)
        self.assertIn('aria-label="Talos"', td.brand_logo("talos"))
        # Every page role a composition may use exists in every theme.
        for name, spec in td.BRANDS.items():
            for mode in ("light", "dark"):
                self.assertEqual(
                    set(spec["page"][mode]), set(td.BRANDS["macs"]["page"]["light"]), (name, mode)
                )

    def test_active_brand_follows_the_deployment(self):
        cases = [
            ({}, "talos"),
            ({"TALOS_BRAND": "macs"}, "macs"),
            ({"TALOS_DASHBOARD_THEME": "MACS"}, "macs"),
            # A profile without a dashboard theme (brand.json) gets the neutral one.
            ({"TALOS_DASHBOARD_THEME": "acme", "TALOS_BRAND": "acme"}, "talos"),
            ({"TALOS_DASHBOARD_THEME": "talos", "TALOS_BRAND": "macs"}, "talos"),
        ]
        for env, expected in cases:
            with self.subTest(env=env), patch.dict(td.os.environ, env, clear=True):
                self.assertEqual(td.active_brand(), expected)
                self.assertIn(f'aria-label="{expected}"', td.brand_logo().replace("Talos", "talos"))

    def test_index_covers_all_sources_and_dependency_hints(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sources = root / "public/examples/ts"
            for folder in (sources, sources / "gl", sources / "archive"):
                folder.mkdir(parents=True, exist_ok=True)
            (sources / "tree.ts").write_text(
                "/*\ntitle: Tree\ncategory: tree\n*/\noption = {};", encoding="utf-8"
            )
            (sources / "gl/surface.js").write_text(
                "/*\ntitle: Surface\ncategory: surface\n*/\nfetch(ROOT_PATH);", encoding="utf-8"
            )
            (sources / "archive/old.js").write_text(
                "/*\ntitle: Old\ncategory: custom\n*/\nrenderItem()", encoding="utf-8"
            )
            self.assertEqual(build(root), 3)
            with (root / "index.tsv").open(encoding="utf-8") as stream:
                rows = {r["id"]: r for r in csv.DictReader(stream, delimiter="\t")}
            self.assertEqual(rows["surface"]["visibility"], "gallery")
            self.assertIn("external-data", rows["surface"]["dependency_hints"])
            self.assertEqual(rows["old"]["visibility"], "supplemental")
            for row in rows.values():
                self.assertTrue((root / row["source"]).is_file())


if __name__ == "__main__":
    unittest.main()
