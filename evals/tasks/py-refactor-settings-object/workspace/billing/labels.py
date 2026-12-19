from . import settings

def label(number):
    return f"{settings.PREFIX}-{number:0{settings.WIDTH}d}"
