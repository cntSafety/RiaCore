## RiaCore 0.7.1

**Workspace compatibility:** RiaCore 0.7.1 requires workspace schema 2.0.0. Workspaces on schema 1.x require explicit migration before they can be opened.

- **Graph storage:** RiaGraph 0.43.0 backs native namespaces for imports, safety analysis, and graph queries. RiaGraph is the sole graph engine.
- **Safety analysis:** Malfunctions distinguish violated requirements from risk-reduction requirements. Both roles can search and browse requirements in connected imports. Review verdicts, author replies, and tree navigation are clearer.
- **Performance:** Malfunction editing and autosave do less redundant work, reducing delays in larger workspaces.
- **Reliability:** Invalid safety writes and CLI persistence failures report errors. This release also improves ARXML validation, Sphinx-Needs imports, and SysML port ASIL checks.
- **Packaging:** Built-in importers ship as signed plug-ins. Downloads include the Linux x64 AppImage, macOS arm64 DMG, Windows x64 MSI and portable ZIP, and a matching source archive.
