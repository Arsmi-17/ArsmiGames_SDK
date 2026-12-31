using System;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using UnityEditor;
using UnityEditor.Build;
using UnityEditor.Build.Reporting;
using UnityEngine;

namespace ArsmiGames.EditorTools
{
    [Serializable]
    internal sealed class ArsmiProjectBuildSettings
    {
        public string outputPath = "";
        public string orientation = "";
    }

    internal static class ArsmiProjectBuildPreferences
    {
        private static string ProjectRoot => Directory.GetParent(Application.dataPath).FullName;
        private static string SettingsPath => Path.Combine(ProjectRoot, "UserSettings", "ArsmiBuild.json");

        // EditorPrefs belongs to the Editor installation. The old unqualified keys made a
        // build of one game suggest another game's output and orientation. UserSettings is
        // private to this Unity project and survives a Library cache clean.
        private static ArsmiProjectBuildSettings Load()
        {
            try
            {
                if (File.Exists(SettingsPath))
                    return JsonUtility.FromJson<ArsmiProjectBuildSettings>(File.ReadAllText(SettingsPath))
                           ?? new ArsmiProjectBuildSettings();
            }
            catch (Exception error)
            {
                Debug.LogWarning($"[Arsmi] Could not read project build settings: {error.Message}");
            }
            return new ArsmiProjectBuildSettings();
        }

        private static void Save(ArsmiProjectBuildSettings settings)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(SettingsPath));
            File.WriteAllText(SettingsPath, JsonUtility.ToJson(settings, true));
        }

        public static string BuildPath()
        {
            // The size record is written by both Unity's Build button and the Arsmi button.
            // Reuse its last output first so the next build keeps Unity's incremental path.
            var recorded = ArsmiBuildSizeRecord.Load()?.outputPath;
            if (!string.IsNullOrWhiteSpace(recorded) && Directory.Exists(recorded)) return recorded;

            var saved = Load().outputPath;
            if (!string.IsNullOrWhiteSpace(saved)) return saved;

            var unityPath = EditorUserBuildSettings.GetBuildLocation(BuildTarget.WebGL);
            if (!string.IsNullOrWhiteSpace(unityPath))
                return Path.GetFullPath(Path.IsPathRooted(unityPath)
                    ? unityPath : Path.Combine(ProjectRoot, unityPath));

            return Path.Combine(ProjectRoot, "Builds", "WebGL");
        }

        public static void SaveBuildPath(string path)
        {
            var settings = Load();
            settings.outputPath = path;
            Save(settings);
            EditorUserBuildSettings.SetBuildLocation(BuildTarget.WebGL, path);
        }

        public static Orientation GetOrientation()
        {
            var saved = Load().orientation;
            if (Enum.TryParse(saved, true, out Orientation chosen)) return chosen;

            // Preserve each project's last built shape when moving away from the old shared key.
            var output = ArsmiBuildSizeRecord.Load()?.outputPath;
            var index = string.IsNullOrWhiteSpace(output) ? "" : Path.Combine(output, "index.html");
            if (File.Exists(index))
            {
                var match = Regex.Match(File.ReadAllText(index),
                    "<html\\b[^>]*\\bdata-orientation=\"([^\"]+)\"", RegexOptions.IgnoreCase);
                if (match.Success && Enum.TryParse(match.Groups[1].Value, true, out chosen))
                    return chosen;
            }

            return Orientation.Landscape;
        }

        public static void SaveOrientation(Orientation orientation)
        {
            var settings = Load();
            settings.orientation = orientation.ToString();
            Save(settings);
        }
    }

    /// <summary>
    /// Makes a platform-ready WebGL build, and makes a broken one impossible.
    ///
    /// The failure this exists to prevent: Unity's stock template does not load
    /// /sdk/gamehub-sdk.js, so GameHubBridge.jslib never wires itself up, every call
    /// from C# becomes a silent no-op in both directions, and *nothing errors*. The
    /// game just sits there, mute, with an empty log — which tells you nothing about
    /// why. Editing index.html by hand after each build is not a fix; it is a step
    /// someone eventually forgets, and then ships.
    ///
    /// So this hooks the build itself:
    ///
    ///   before — force the settings a hosted game needs (template above all).
    ///   after  — read the index.html that was actually produced and fail the build
    ///            if the SDK is not in it.
    ///
    /// Both run for *any* WebGL build, including File → Build Settings. The menu item
    /// below is a convenience, not the enforcement.
    /// </summary>
    /// <summary>Which way up the game is meant to be played.</summary>
    public enum Orientation
    {
        Landscape,
        Portrait,

        /// <summary>
        /// Whichever way the player is holding the device.
        ///
        /// For a game that genuinely plays either way up. The canvas takes the shape of the
        /// window rather than a fixed one, so an upright phone gets a portrait game and the
        /// same phone turned gets a landscape one — handled entirely by a media query in the
        /// WebGL template, with nothing to run at build time or at play time.
        ///
        /// Only choose it if your game actually lays out both ways. A landscape-only game
        /// built as Auto will be squeezed into a portrait frame on a phone, which is worse
        /// than the black bars the lock would have given it.
        /// </summary>
        Auto,
    }

    public class ArsmiWebGLBuildProcessor : IPreprocessBuildWithReport, IPostprocessBuildWithReport
    {
        public const string Template = "PROJECT:ArsmiGames";
        public const string SdkFile = "gamehub-sdk.js";

        public int callbackOrder => 0;

        public void OnPreprocessBuild(BuildReport report)
        {
            if (report.summary.platform != BuildTarget.WebGL) return;

            // The template lives in the package and is copied into Assets/WebGLTemplates on
            // load, because Unity will not look for it anywhere else. Re-assert that here:
            // this is the last moment we can, and a build without it is a mute game.
            ArsmiTemplateInstaller.Install(force: false);

            if (PlayerSettings.WebGL.template != Template)
            {
                Debug.Log($"[Arsmi] WebGL template was '{PlayerSettings.WebGL.template}' — forcing '{Template}'.");
                PlayerSettings.WebGL.template = Template;
            }

            // The platform serves the build as static files and does not set
            // Content-Encoding, so without the fallback decompressor a Brotli build
            // simply fails to load in the browser.
            if (!PlayerSettings.WebGL.decompressionFallback)
            {
                Debug.Log("[Arsmi] Enabling WebGL decompression fallback (the platform serves static files).");
                PlayerSettings.WebGL.decompressionFallback = true;
            }

            // The game lives in an iframe with platform chrome around it. Without this,
            // clicking anything outside the canvas — the fullscreen button, a menu —
            // takes focus off the canvas and Unity stops rendering until you click back.
            if (!PlayerSettings.runInBackground)
            {
                Debug.Log("[Arsmi] Enabling Run In Background (the game must not freeze when the player clicks platform UI).");
                PlayerSettings.runInBackground = true;
            }

            if (!ArsmiTemplateInstaller.IsInstalled())
            {
                throw new BuildFailedException(
                    "[Arsmi] The ArsmiGames WebGL template is missing from Assets/WebGLTemplates, and could not be " +
                    "installed from the package. That template is what loads the platform SDK; without it the game " +
                    "cannot talk to Arsmi Games at all.\n" +
                    "Try Arsmi Games → Reinstall WebGL template, and check the Console for why the copy failed.");
            }

            VerifyTemplateMacros();
        }

        /// <summary>
        /// Catch an empty template macro before Unity's preprocessor does.
        ///
        /// Unity substitutes anything between triple braces by evaluating it as an expression.
        /// It scans the raw text, so it finds them inside HTML comments too — and an empty one
        /// fails the build with
        ///
        ///     Preprocessor error "TypeError: Cannot read property 'toString' of undefined"
        ///
        /// which names the file but not the line, and reads like a corrupt Unity install rather
        /// than a typo in a comment. It has already cost one afternoon. The message below costs
        /// nothing and says exactly where to look.
        /// </summary>
        private static void VerifyTemplateMacros()
        {
            var index = ArsmiTemplateInstaller.InstalledFile("index.html");
            if (index == null) return;

            var lines = File.ReadAllLines(index);
            for (var i = 0; i < lines.Length; i++)
            {
                // An empty or whitespace-only macro. A macro with a name in it is Unity's
                // business, and if the name is wrong Unity says so clearly.
                if (!Regex.IsMatch(lines[i], @"\{\{\{\s*\}\}\}")) continue;

                throw new BuildFailedException(
                    $"[Arsmi] The WebGL template has an empty macro on line {i + 1} of index.html:\n\n" +
                    $"    {lines[i].Trim()}\n\n" +
                    "Unity evaluates whatever sits between triple braces, and an empty one throws — " +
                    "even inside an HTML comment, because the preprocessor scans the raw text and does " +
                    "not know what a comment is.\n\n" +
                    "Remove it, or run Arsmi Games → Reinstall WebGL template to restore the packaged one.");
            }
        }

        public void OnPostprocessBuild(BuildReport report)
        {
            if (report.summary.platform != BuildTarget.WebGL) return;

            var output = report.summary.outputPath;
            var index = Path.Combine(output, "index.html");

            if (!File.Exists(index))
            {
                throw new BuildFailedException($"[Arsmi] No index.html in the build output ({output}).");
            }

            // The whole point. Verify against the file that was actually written, not
            // against the template we hoped was used.
            var html = File.ReadAllText(index);
            if (!html.Contains(SdkFile))
            {
                throw new BuildFailedException(
                    $"[Arsmi] The build's index.html does not load {SdkFile}.\n" +
                    "The game would load, look fine, and be unable to reach the platform — no saves, " +
                    "no leaderboards, and no error to tell you why.\n" +
                    "Set Player Settings → WebGL → Resolution and Presentation → WebGL Template to 'ArsmiGames' and build again.");
            }

            // The bundled copy is what makes the build work off the platform's origin —
            // on a static host the absolute /sdk/ path resolves against THAT host and
            // 404s. Without this file the game is mute everywhere except the platform,
            // which is the hardest version of this bug to spot.
            var bundled = Path.Combine(output, SdkFile);
            if (!File.Exists(bundled))
            {
                throw new BuildFailedException(
                    $"[Arsmi] {SdkFile} was not copied into the build.\n" +
                    "It must sit next to index.html in the template. Without it the game can only reach the " +
                    "platform when the platform itself is serving it, and sits there silently doing nothing on " +
                    "any other host — a static host, Cloudflare Pages, file://.\n" +
                    "Run Arsmi Games → Reinstall WebGL template and build again.");
            }

            VerifySdkIsCurrent(bundled);
            StampOrientation(index);

            // Recorded here, not in the menu path, so a build made with Unity's own Build button is
            // measured too. The report is the only place per-asset packed sizes exist — Unity
            // discards them with the BuildReport when the build ends.
            ArsmiBuildSizeRecord.Capture(report);

            Debug.Log($"[Arsmi] WebGL build verified: SDK {SdkVersion(File.ReadAllText(bundled))}, " +
                      $"{ChosenOrientation().ToString().ToLowerInvariant()}. → {output}");
        }

        /// <summary>
        /// The bundled SDK must be the package's SDK, byte for byte.
        ///
        /// "The file is there" was the old check, and a stale file passes it. That is not a
        /// hypothetical: a game shipped a gamehub-sdk.js four hundred lines shorter than the
        /// current one, from before the platform could ask a game what it implements. It
        /// answered the handshake, so it looked connected. It could not answer anything else,
        /// so every publish requirement failed, and the developer was sent looking for a bug
        /// in code that was working perfectly.
        ///
        /// An SDK is a protocol. A stale one does not error — it disagrees, silently. So the
        /// build refuses to produce one.
        /// </summary>
        private static void VerifySdkIsCurrent(string bundled)
        {
            var canonical = ArsmiTemplateInstaller.PackageFile(SdkFile);
            if (canonical == null)
            {
                // Cannot prove it either way. Say so rather than passing in silence — a check
                // that quietly does nothing is worse than no check, because it is trusted.
                Debug.LogWarning(
                    $"[Arsmi] Could not find {SdkFile} inside the package, so the build could not verify " +
                    "that the SDK it bundled is the current one. Reinstall com.arsmi.gamehub.");
                return;
            }

            if (SameContent(canonical, bundled)) return;

            throw new BuildFailedException(
                $"[Arsmi] The {SdkFile} in this build is not the one in the package.\n\n" +
                $"  build:   {SdkVersion(File.ReadAllText(bundled))}  ({bundled})\n" +
                $"  package: {SdkVersion(File.ReadAllText(canonical))}  ({canonical})\n\n" +
                "The SDK is the protocol the platform speaks. An out-of-date copy still answers the " +
                "handshake, so the game looks connected — it just cannot answer the questions the " +
                "platform asks before it will publish anything, and none of that errors.\n\n" +
                "This is almost always an edited or left-over copy in Assets/WebGLTemplates/ArsmiGames/. " +
                "Run Arsmi Games → Reinstall WebGL template and build again.");
        }

        /// <summary>Writes the chosen orientation into the built index.html.</summary>
        private static void StampOrientation(string index)
        {
            var want = ChosenOrientation().ToString().ToLowerInvariant();
            var html = File.ReadAllText(index);

            // ONLY the <html> opening tag's attribute, never every data-orientation in the file.
            //
            // The template's CSS carries `html[data-orientation="portrait"]` as a selector, and
            // a blind global replace would rewrite THAT too — so a landscape build would turn the
            // portrait rule into a second landscape rule and quietly lose the portrait lock. The
            // orientation belongs on the <html> element; that is the only occurrence we touch.
            var pattern = new Regex(
                "(<html\\b[^>]*\\bdata-orientation=\")[^\"]*(\")",
                RegexOptions.IgnoreCase);

            if (!pattern.IsMatch(html))
            {
                Debug.LogWarning(
                    "[Arsmi] index.html's <html> tag has no data-orientation attribute to stamp — the platform " +
                    "will fall back to the orientation on the game record. Reinstall the WebGL template to fix this.");
                return;
            }

            File.WriteAllText(index, pattern.Replace(html, $"${{1}}{want}$2", 1));
        }

        /// <summary>What the menu (or -arsmiOrientation) last asked for. Landscape if never asked.</summary>
        public static Orientation ChosenOrientation()
        {
            // Parsed rather than compared, so adding a shape to the enum does not need a new
            // branch here. Landscape remains what an unset or unreadable pref means: it is what
            // every build made before Auto existed got, and a default that changed under a
            // developer would reshape their next build without their asking.
            return ArsmiProjectBuildPreferences.GetOrientation();
        }

        /// <summary>The SDK's self-reported version, for error messages. "unknown" if absent.</summary>
        private static string SdkVersion(string js)
        {
            var found = Regex.Match(js, "var SDK_VERSION = \"([^\"]+)\"");
            // An SDK old enough to have no version constant is exactly the one worth naming.
            return found.Success ? $"v{found.Groups[1].Value}" : "an unversioned build (pre-1.0)";
        }

        private static bool SameContent(string a, string b)
        {
            var left = File.ReadAllBytes(a);
            var right = File.ReadAllBytes(b);
            if (left.Length != right.Length) return false;
            for (var i = 0; i < left.Length; i++)
            {
                if (left[i] != right[i]) return false;
            }
            return true;
        }
    }

    public static class ArsmiBuild
    {
        // %&b — Ctrl+Alt+B. (% = Ctrl, & = Alt, # = Shift.) It was Ctrl+Shift+B, which Unity
        // itself uses for Build Settings on some layouts, and which several IDEs take.
        /// <summary>
        /// Opens the build window rather than building.
        ///
        /// It used to ask for orientation in a modal dialog and take the scene list silently from
        /// Build Settings. Orientation is recoverable — a wrongly shaped frame is obvious and one
        /// rebuild away. Which scene sits at index 0 is not: the build succeeds, uploads, and starts
        /// on the wrong screen, with nothing anywhere saying why. So the list is shown before the
        /// folder picker, next to the settings the platform requires.
        /// </summary>
        [MenuItem("Arsmi Games/Build WebGL… %&b", priority = 0)]
        public static void BuildWebGL()
        {
            ArsmiBuildWindow.Open();
        }

        /// <summary>
        /// The build itself. Called by the window once the scenes and orientation are settled.
        /// </summary>
        public static void RunInteractiveBuild()
        {
            var scenes = EditorBuildSettings.scenes
                .Where(scene => scene.enabled)
                .Select(scene => scene.path)
                .ToArray();

            if (scenes.Length == 0)
            {
                EditorUtility.DisplayDialog("Arsmi Games",
                    "No scenes are enabled in Build Settings, so the build would be empty.", "OK");
                return;
            }

            var previous = ArsmiProjectBuildPreferences.BuildPath();
            var suggestedName = Path.GetFileName(previous);
            var startIn = Path.GetDirectoryName(previous);

            var output = EditorUtility.SaveFolderPanel("Build WebGL to…", startIn ?? "", suggestedName);
            if (string.IsNullOrEmpty(output)) return;

            var options = new BuildPlayerOptions
            {
                scenes = scenes,
                locationPathName = output,
                target = BuildTarget.WebGL,
                targetGroup = BuildTargetGroup.WebGL,
                options = BuildOptions.None,
            };

            // The pre/post processors above do the enforcing and the verifying; if either
            // is unhappy the build fails rather than quietly producing a mute game.
            var report = BuildPipeline.BuildPlayer(options);
            var summary = report.summary;

            if (summary.result == BuildResult.Succeeded)
            {
                ArsmiProjectBuildPreferences.SaveBuildPath(output);
                var megabytes = summary.totalSize / (1024f * 1024f);
                Debug.Log($"[Arsmi] Build succeeded — {megabytes:0.0} MB in {summary.totalTime.TotalSeconds:0} s.");
                EditorUtility.RevealInFinder(Path.Combine(output, "index.html"));
            }
            else
            {
                Debug.LogError($"[Arsmi] Build {summary.result}. See the errors above.");
            }
        }

        /// <summary>
        /// For CI: Unity.exe -quit -batchmode -executeMethod ArsmiGames.EditorTools.ArsmiBuild.BuildFromCommandLine
        /// -arsmiOutput &lt;folder&gt; [-arsmiOrientation portrait|landscape|auto]
        /// [-arsmiCompression gzip|brotli|disabled]
        /// </summary>
        public static void BuildFromCommandLine()
        {
            var args = Environment.GetCommandLineArgs();
            var output = "";
            var orientation = "";
            var compression = "";
            for (var i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == "-arsmiOutput") output = args[i + 1];
                if (args[i] == "-arsmiOrientation") orientation = args[i + 1];
                if (args[i] == "-arsmiCompression") compression = args[i + 1];
            }
            if (string.IsNullOrEmpty(output)) output = Path.Combine("Builds", "WebGL");

            // Batch mode has no one to ask, so it takes the flag — and when the flag is absent
            // it inherits whatever the last interactive build chose, which on a CI machine is
            // landscape (the default). An unrecognised value is a typo, and a typo that
            // silently builds the wrong shape is worth stopping for.
            if (!string.IsNullOrEmpty(orientation))
            {
                if (!Enum.TryParse<Orientation>(orientation, ignoreCase: true, out var parsed))
                {
                    Debug.LogError($"[Arsmi] -arsmiOrientation must be 'landscape', 'portrait' or 'auto', not '{orientation}'.");
                    EditorApplication.Exit(1);
                    return;
                }
                ArsmiProjectBuildPreferences.SaveOrientation(parsed);
            }

            if (!string.IsNullOrEmpty(compression))
            {
                if (!Enum.TryParse(compression, true, out WebGLCompressionFormat format) ||
                    !Enum.IsDefined(typeof(WebGLCompressionFormat), format))
                {
                    Debug.LogError($"[Arsmi] -arsmiCompression must be 'gzip', 'brotli' or 'disabled', not '{compression}'.");
                    EditorApplication.Exit(1);
                    return;
                }
                PlayerSettings.WebGL.compressionFormat = format;
            }

            var scenes = EditorBuildSettings.scenes.Where(s => s.enabled).Select(s => s.path).ToArray();

            var report = BuildPipeline.BuildPlayer(new BuildPlayerOptions
            {
                scenes = scenes,
                locationPathName = output,
                target = BuildTarget.WebGL,
                targetGroup = BuildTargetGroup.WebGL,
            });

            // Batch mode ignores thrown exceptions for the exit code unless we say so.
            if (report.summary.result != BuildResult.Succeeded)
            {
                EditorApplication.Exit(1);
                return;
            }

            ArsmiProjectBuildPreferences.SaveBuildPath(report.summary.outputPath);
            Debug.Log($"[Arsmi] Build succeeded in {report.summary.totalTime.TotalSeconds:0.0} s " +
                      $"({PlayerSettings.WebGL.compressionFormat}) → {report.summary.outputPath}");
        }

    }
}
