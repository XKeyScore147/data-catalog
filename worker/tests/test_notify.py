from catalog_worker import notify


def test_mask_hides_most_digits():
    assert notify.mask("+919876543210") == "+91…10"
    assert "98765" not in notify.mask("+919876543210")
    assert notify.mask("12") == "…"


def test_template_payload_order_and_count():
    cfg = {"mode": "template", "template_name": "import_finished", "template_lang": "en_US", "template_params": 3}
    p = notify._payload(cfg, "+91 98765-43210", ["DB", "completed", "1,000", "0", "5s"], "ignored")
    assert p["to"] == "919876543210" and p["type"] == "template"
    assert p["template"]["language"]["code"] == "en_US"
    assert [x["text"] for x in p["template"]["components"][0]["parameters"]] == ["DB", "completed", "1,000"]


def test_template_without_variables_and_text_mode():
    p = notify._payload({"template_name": "t", "template_params": 0}, "+15550001111", ["a"], "x")
    assert "components" not in p["template"]
    t = notify._payload({"mode": "text"}, "+15550001111", [], "Import completed")
    assert t["type"] == "text" and t["text"]["body"] == "Import completed"


def test_duration_format():
    assert notify._fmt_dur(5) == "5s" and notify._fmt_dur(125) == "2m 5s" and notify._fmt_dur(3720) == "1h 2m"
