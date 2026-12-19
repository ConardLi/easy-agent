DEFAULTS = {"display": {"theme": "light", "columns": ["id", "name"]}, "limit": 20}

def load_settings(theme=None):
    settings = DEFAULTS
    if theme:
        settings["display"]["theme"] = theme
    return settings
