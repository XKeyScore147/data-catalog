<?php
declare(strict_types=1);

namespace DataCatalog;

/**
 * Portal colour theme, chosen by an admin on the Settings page.
 * A theme is one of the presets (defined in assets/app.css as body[data-theme=…]) plus optional
 * colour overrides, rendered as CSS custom properties on <body> by the page shell.
 */
final class Theme
{
    public const PRESETS = ['sunrise', 'ocean', 'candy', 'fresh'];
    /** override key => CSS custom property */
    public const VARS = ['bar' => '--bar1', 'bar2' => '--bar2', 'accent' => '--accent', 'hero1' => '--hero1', 'hero2' => '--hero2',
        'herobtn' => '--herobtn', 'c1' => '--c1', 'c2' => '--c2', 'c3' => '--c3', 'c4' => '--c4'];

    public static function current(): array
    {
        return self::clean((array)(Settings::get('theme') ?: []));
    }

    public static function clean(array $in): array
    {
        $preset = in_array($in['preset'] ?? '', self::PRESETS, true) ? $in['preset'] : 'sunrise';
        $over = [];
        foreach ((array)($in['overrides'] ?? []) as $k => $v) {
            if (isset(self::VARS[$k]) && is_string($v) && preg_match('/^#[0-9a-fA-F]{6}$/', $v)) {
                $over[$k] = strtolower($v);
            }
        }
        return ['preset' => $preset, 'overrides' => $over];
    }

    /** Inline style for <body>: overrides plus readable text colours for the bar and hero button. */
    public static function style(array $t): string
    {
        $css = [];
        foreach ($t['overrides'] as $k => $v) {
            $css[] = self::VARS[$k] . ':' . $v;
        }
        if (isset($t['overrides']['bar'])) {
            $css[] = '--bartext:' . self::ink($t['overrides']['bar']);
            $css[] = '--barpill:' . (self::ink($t['overrides']['bar']) === '#ffffff' ? 'rgba(255,255,255,.22)' : 'rgba(0,0,0,.07)');
            if (!isset($t['overrides']['bar2'])) {
                $css[] = '--bar2:' . $t['overrides']['bar'];
            }
        }
        if (isset($t['overrides']['hero1']) || isset($t['overrides']['hero2'])) {
            $css[] = '--herom:color-mix(in srgb,var(--hero1),var(--hero2))';
        }
        if (isset($t['overrides']['herobtn'])) {
            $css[] = '--herobtntext:' . self::ink($t['overrides']['herobtn']);
        }
        return implode(';', $css);
    }

    /** White or near-black text, whichever reads better on $hex (WCAG relative luminance). */
    public static function ink(string $hex): string
    {
        $c = array_map(fn($i) => hexdec(substr($hex, $i, 2)) / 255, [1, 3, 5]);
        $c = array_map(fn($v) => $v <= 0.03928 ? $v / 12.92 : (($v + 0.055) / 1.055) ** 2.4, $c);
        $l = 0.2126 * $c[0] + 0.7152 * $c[1] + 0.0722 * $c[2];
        return (1.05 / ($l + 0.05)) >= (($l + 0.05) / 0.05) ? '#ffffff' : '#1a1325';
    }
}
