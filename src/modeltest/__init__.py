"""Model test suite: a catalog of test questions, unattended test runs against a
model endpoint, and Claude grading each run.

    db.py        the three tables (questions, test runs, results)
    catalog.py   catalog rows <-> dicts, import from and export to the test workbook
    config.py    time limits and grader settings (data/modeltest/config.json)
"""
