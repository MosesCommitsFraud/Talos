import json

import pytest

from core import branding


@pytest.fixture
def profiles(tmp_path, monkeypatch):
    host, repo = tmp_path / "host", tmp_path / "repo"
    monkeypatch.setattr(branding, "_SEARCH_ROOTS", (str(host), str(repo)))
    branding.get_brand.cache_clear()
    yield host, repo
    branding.get_brand.cache_clear()


def _profile(root, name, brand_name=None, logos=()):
    folder = root / name
    folder.mkdir(parents=True)
    if brand_name:
        (folder / "brand.json").write_text(json.dumps({"name": brand_name}), encoding="utf-8")
    for logo in logos:
        (folder / logo).write_bytes(b"<svg/>")


def test_unset_profile_is_stock_talos(profiles, monkeypatch):
    monkeypatch.delenv("TALOS_BRAND", raising=False)
    assert branding.brand_public() == {
        "name": "Talos",
        "logoSmall": None,
        "logoLarge": None,
        "language": None,
        "accent": None,
    }


def test_profile_supplies_name_and_logos(profiles, monkeypatch):
    _, repo = profiles
    _profile(repo, "acme", "Acme AI", ["logo-small.svg", "logo-large.png"])
    monkeypatch.setenv("TALOS_BRAND", "acme")
    assert branding.brand_public() == {
        "name": "Acme AI",
        "logoSmall": "/branding/logo-small",
        "logoLarge": "/branding/logo-large",
        "language": None,
        "accent": None,
    }
    assert branding.get_brand().logo_large.endswith("logo-large.png")


def test_host_profile_wins_over_repo(profiles, monkeypatch):
    host, repo = profiles
    _profile(repo, "acme", "Repo Name")
    _profile(host, "acme", "Host Name")
    monkeypatch.setenv("TALOS_BRAND", "acme")
    assert branding.get_brand().name == "Host Name"


def test_the_only_shipped_profile_is_the_default(profiles, monkeypatch):
    _, repo = profiles
    _profile(repo, "acme", "Acme AI", ["logo-small.svg"])
    monkeypatch.delenv("TALOS_BRAND", raising=False)
    assert branding.get_brand().name == "Acme AI"
    assert branding.get_brand().logo_small.endswith("logo-small.svg")


def test_an_unknown_name_falls_back_to_the_only_shipped_profile(profiles, monkeypatch):
    _, repo = profiles
    _profile(repo, "acme", "Acme AI")
    monkeypatch.setenv("TALOS_BRAND", "typo")
    assert branding.get_brand().name == "Acme AI"


def test_several_shipped_profiles_leave_the_default_at_talos(profiles, monkeypatch):
    _, repo = profiles
    _profile(repo, "acme", "Acme AI")
    _profile(repo, "talos", "Talos")
    monkeypatch.delenv("TALOS_BRAND", raising=False)
    assert branding.get_brand().name == "Talos"
    monkeypatch.setenv("TALOS_BRAND", "acme")
    branding.get_brand.cache_clear()
    assert branding.get_brand().name == "Acme AI"


def test_a_host_only_profile_does_not_become_the_default(profiles, monkeypatch):
    host, _ = profiles
    _profile(host, "acme", "Acme AI")
    monkeypatch.delenv("TALOS_BRAND", raising=False)
    assert branding.get_brand().name == "Talos"


@pytest.mark.parametrize("value", ["missing", "../etc", ""])
def test_unknown_or_invalid_profile_falls_back(profiles, monkeypatch, value):
    monkeypatch.setenv("TALOS_BRAND", value)
    assert branding.get_brand().name == "Talos"
    assert branding.get_brand().logo_small is None


def _meta(root, name, meta):
    folder = root / name
    folder.mkdir(parents=True)
    (folder / "brand.json").write_text(json.dumps(meta), encoding="utf-8")


def _clear_sql_env(monkeypatch):
    for f in branding.SQL_HEADER_FIELDS:
        monkeypatch.delenv(f"TALOS_MCP_SQL_HEADER_{f.upper()}", raising=False)


def test_stock_talos_has_neutral_defaults(profiles, monkeypatch):
    monkeypatch.delenv("TALOS_BRAND", raising=False)
    _clear_sql_env(monkeypatch)
    b = branding.get_brand()
    assert (b.language, b.dashboard_theme) == (None, "talos")
    assert branding.sql_header_names() == {
        "host": "talos-sql-host",
        "database": "talos-sql-database",
        "user": "talos-sql-user",
        "password": "talos-sql-password",
    }


def test_profile_supplies_language_theme_and_sql_headers(profiles, monkeypatch):
    _, repo = profiles
    _meta(
        repo,
        "acme",
        {
            "name": "Acme",
            "language": "DE",
            "accent": "#0A7D4F",
            "sql_headers": {"host": "Acme-Host", "user": "bad header!", "password": 7},
        },
    )
    monkeypatch.setenv("TALOS_BRAND", "acme")
    _clear_sql_env(monkeypatch)
    b = branding.get_brand()
    assert b.language == "de"
    assert b.dashboard_theme == "acme"  # defaults to the profile name
    assert branding.brand_public()["language"] == "de"
    assert branding.brand_public()["accent"] == "#0a7d4f"
    # Invalid names fall back field by field.
    assert branding.sql_header_names() == {
        "host": "acme-host",
        "database": "talos-sql-database",
        "user": "talos-sql-user",
        "password": "talos-sql-password",
    }


def test_env_wins_over_profile_sql_headers(profiles, monkeypatch):
    _, repo = profiles
    _meta(repo, "acme", {"sql_headers": {"host": "acme-host"}})
    monkeypatch.setenv("TALOS_BRAND", "acme")
    _clear_sql_env(monkeypatch)
    monkeypatch.setenv("TALOS_MCP_SQL_HEADER_HOST", "my-host")
    monkeypatch.setenv("TALOS_MCP_SQL_HEADER_USER", "")  # compose passes empty = unset
    names = branding.sql_header_names()
    assert names["host"] == "my-host"
    assert names["user"] == "talos-sql-user"


def test_unknown_language_and_bad_json_are_ignored(profiles, monkeypatch):
    _, repo = profiles
    _meta(repo, "acme", {"language": "fr", "accent": "red;}", "dashboard_theme": "Not Valid!"})
    folder = repo / "broken"
    folder.mkdir()
    (folder / "brand.json").write_text("[1, 2]", encoding="utf-8")
    monkeypatch.setenv("TALOS_BRAND", "acme")
    b = branding.get_brand()
    assert (b.language, b.accent, b.dashboard_theme) == (None, None, "acme")
    branding.get_brand.cache_clear()
    monkeypatch.setenv("TALOS_BRAND", "broken")
    assert branding.get_brand().name == "Talos"


def test_the_page_carries_the_profile(profiles, monkeypatch):
    _, repo = profiles
    _profile(repo, "acme", "Acme & Co", ["logo-small.svg"])
    monkeypatch.setenv("TALOS_BRAND", "acme")
    page = branding.branded_page('<head><link rel="icon" href="x" /><title>Talos</title></head>')
    assert "<title>Acme &amp; Co</title>" in page
    assert '<link rel="icon" href="/branding/logo-small" />' in page
    assert '<meta name="talos-brand"' in page
    assert branding.brand_file("logo-small")[1] == "image/svg+xml"
    assert branding.brand_file("logo-large") is None
    assert branding.brand_file("brand.json") is None


def test_the_shipped_macs_profile_keeps_its_deployment_working(monkeypatch):
    """TALOS_BRAND=macs alone must restore what the macs instances relied on
    before these settings became neutral."""
    monkeypatch.setenv("TALOS_BRAND", "macs")
    _clear_sql_env(monkeypatch)
    branding.get_brand.cache_clear()
    try:
        b = branding.get_brand()
        assert (b.name, b.language, b.dashboard_theme) == ("macs", "de", "macs")
        assert branding.sql_header_names() == {
            "host": "macs-sql-host",
            "database": "macs-sql-database",
            "user": "macs-sql-user",
            "password": "macs-sql-password",
        }
    finally:
        branding.get_brand.cache_clear()
