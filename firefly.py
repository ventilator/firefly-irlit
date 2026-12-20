"""Single entry point for the standalone Windows application."""

import multiprocessing
import sys


def main():
    multiprocessing.freeze_support()
    if "--backend" in sys.argv:
        sys.argv.remove("--backend")
        import logging
        from diagnostics import configure_backend
        logging.basicConfig(level=logging.INFO)
        configure_backend()
        from web_server import main as backend_main
        return backend_main()
    from desktop import main as desktop_main
    return desktop_main()


if __name__ == "__main__":
    sys.exit(main())
