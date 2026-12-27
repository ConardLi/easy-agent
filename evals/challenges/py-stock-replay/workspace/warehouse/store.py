import sqlite3


def apply(path, events):
    db = sqlite3.connect(path)
    try:
        db.execute("CREATE TABLE IF NOT EXISTS stock (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)")
        for _, sku, delta in events:
            db.execute("INSERT INTO stock VALUES (?, ?) ON CONFLICT(sku) DO UPDATE SET qty = qty + excluded.qty", (sku, delta))
            db.commit()
        return dict(db.execute("SELECT sku, qty FROM stock"))
    finally:
        db.close()
