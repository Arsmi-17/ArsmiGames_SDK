using UnityEditor;
using UnityEditor.PackageManager;
using UnityEditor.PackageManager.UI;
using UnityEngine;

namespace ArsmiGames.EditorTools
{
    /// <summary>Opens Unity's local multi-player editor workflow for testing multiplayer games.</summary>
    public static class ArsmiPlayInstances
    {
        private const string MultiplayerPlayModePackage = "com.unity.multiplayer.playmode";
        private const string MultiplayerPlayModeMenu = "Window/Multiplayer/Multiplayer Play Mode";

        [MenuItem("Arsmi Games/Play Instances", priority = 10)]
        public static void OpenPlayInstances()
        {
            if (!Application.unityVersion.StartsWith("6000.", System.StringComparison.Ordinal))
            {
                EditorUtility.DisplayDialog("Play Instances",
                    "Unity Multiplayer Play Mode requires Unity 6. Open this project with Unity 6 to run multiple editor players.",
                    "OK");
                return;
            }

            if (EditorApplication.ExecuteMenuItem(MultiplayerPlayModeMenu)) return;

            EditorUtility.DisplayDialog("Play Instances",
                "Install Multiplayer Play Mode from Window > Package Management > Package Manager. " +
                "Select Unity Registry, search for Multiplayer Play Mode, and install it. " +
                "Then choose Arsmi Games > Play Instances again, enable the additional players, and press Play.",
                "OK");
        }
    }
}

