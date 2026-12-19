import configparser

def settings(path):
    config = configparser.ConfigParser()
    config.read(path)
    return config
