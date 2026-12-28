package com.starry.island;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.PixelFormat;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.view.animation.DecelerateInterpolator;
import android.view.animation.OvershootInterpolator;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.File;
import java.nio.charset.StandardCharsets;

public class IslandService extends Service {
    private static final String TAG = "StarryIsland";
    private static final String CH_ID = "starry_island_fgs";
    private static final int NOTIF_ID = 8787;

    private WindowManager wm;
    private View curView;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private Runnable autoDismissTask;

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
        ensureForeground();
    }

    private void ensureForeground() {
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (Build.VERSION.SDK_INT >= 26 && nm != null) {
            NotificationChannel ch = new NotificationChannel(CH_ID, "群星灵动岛", NotificationManager.IMPORTANCE_MIN);
            ch.setShowBadge(false);
            ch.setSound(null, null);
            nm.createNotificationChannel(ch);
        }
        Notification.Builder nb = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CH_ID)
            : new Notification.Builder(this);
        Notification n = nb
            .setContentTitle("群星灵动岛")
            .setContentText("快捷跳转就绪")
            .setSmallIcon(R.drawable.ic_bili)
            .setOngoing(false)
            .build();
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIF_ID, n);
            }
        } catch (Throwable t) {
            Log.w(TAG, "startForeground fallback: " + t);
            try { startForeground(NOTIF_ID, n); } catch (Throwable ignored) {}
        }
    }

    private static String extraText(Intent i, String key, String b64Key, String def) {
        if (i == null) return def;
        String b64 = i.getStringExtra(b64Key);
        if (b64 != null && !b64.isEmpty()) {
            try {
                String s = new String(Base64.decode(b64, Base64.DEFAULT), StandardCharsets.UTF_8).trim();
                if (!s.isEmpty()) return s;
            } catch (Throwable ignored) {}
        }
        String raw = i.getStringExtra(key);
        return (raw != null && !raw.trim().isEmpty()) ? raw.trim() : def;
    }

    private int dp(float v) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics()));
    }

    private int statusBarTop() {
        int h = 0;
        int resId = getResources().getIdentifier("status_bar_height", "dimen", "android");
        if (resId > 0) h = getResources().getDimensionPixelSize(resId);
        return Math.max(h, dp(32)) + dp(4);
    }

    private static int parseColor(String hex, int def) {
        try { return Color.parseColor(hex); } catch (Throwable t) { return def; }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        ensureForeground();
        if (intent == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if ("dismiss".equals(intent.getStringExtra("cmd"))) {
            dismissNow(true);
            return START_NOT_STICKY;
        }

        final String url = extraText(intent, "url", "url_b64", "");
        if (url.isEmpty()) {
            Log.w(TAG, "missing url");
            stopSelf();
            return START_NOT_STICKY;
        }
        final String deepUrl = extraText(intent, "deep_url", "deep_url_b64", "");
        final String title = extraText(intent, "title", "title_b64", "检测到 B站链接");
        final String sub = extraText(intent, "sub", "sub_b64", "点击直接跳转哔哩哔哩");
        final String pkg = extraText(intent, "pkg", "pkg_b64", "tv.danmaku.bili");
        final String cta = extraText(intent, "cta", "cta_b64", "打开 B站");
        final String accentHex = extraText(intent, "accent", "accent_b64", "#FB7299");
        final String iconPath = extraText(intent, "icon_path", "icon_path_b64", "");
        int timeoutMs = intent.getIntExtra("timeout_ms", 10000);
        if (timeoutMs < 3000) timeoutMs = 3000;
        if (timeoutMs > 30000) timeoutMs = 30000;

        if (!Settings.canDrawOverlays(this)) {
            Log.e(TAG, "SYSTEM_ALERT_WINDOW not granted");
            stopSelf();
            return START_NOT_STICKY;
        }

        showCapsule(url, deepUrl, title, sub, pkg, cta, parseColor(accentHex, 0xFFFB7299), iconPath, timeoutMs);
        return START_NOT_STICKY;
    }

    private void removeCurImmediate() {
        if (autoDismissTask != null) {
            handler.removeCallbacks(autoDismissTask);
            autoDismissTask = null;
        }
        if (curView != null && wm != null) {
            try { wm.removeViewImmediate(curView); } catch (Throwable ignored) {}
            curView = null;
        }
    }

    private void dismissNow(boolean stopAfter) {
        if (autoDismissTask != null) {
            handler.removeCallbacks(autoDismissTask);
            autoDismissTask = null;
        }
        final View v = curView;
        if (v == null) {
            if (stopAfter) stopSelf();
            return;
        }
        curView = null;
        v.animate()
            .alpha(0f)
            .translationY(-dp(24))
            .scaleX(0.84f)
            .scaleY(0.84f)
            .setDuration(180)
            .setInterpolator(new DecelerateInterpolator())
            .withEndAction(() -> {
                try { if (wm != null) wm.removeViewImmediate(v); } catch (Throwable ignored) {}
                if (stopAfter && curView == null) stopSelf();
            })
            .start();
    }

    private void openTarget(String deepUrl, String webUrl, String pkg) {
        // 1. 优先用协议直达对应 App（如 bilibili://video/BV...）
        if (deepUrl != null && !deepUrl.isEmpty()) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(deepUrl));
                if (pkg != null && !pkg.isEmpty()) i.setPackage(pkg);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
                return;
            } catch (Throwable t) {
                Log.w(TAG, "deepUrl with pkg failed: " + t);
            }
        }
        // 2. 用原始 https 链接定向拉起 B站 App
        if (pkg != null && !pkg.isEmpty()) {
            try {
                Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(webUrl));
                i.setPackage(pkg);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
                return;
            } catch (Throwable t) {
                Log.w(TAG, "webUrl with pkg failed: " + t);
            }
        }
        // 3. 兜底交给系统默认打开
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(webUrl));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Throwable t) {
            Log.e(TAG, "fallback open failed: " + t);
        }
    }

    private void showCapsule(
        final String webUrl,
        final String deepUrl,
        final String title,
        final String sub,
        final String pkg,
        final String cta,
        final int accent,
        final String iconPath,
        final int timeoutMs
    ) {
        removeCurImmediate();

        DisplayMetrics dm = getResources().getDisplayMetrics();
        int maxWidth = Math.min(dp(356), dm.widthPixels - dp(24));

        final LinearLayout pill = new LinearLayout(this);
        pill.setOrientation(LinearLayout.HORIZONTAL);
        pill.setGravity(Gravity.CENTER_VERTICAL);
        pill.setPadding(dp(11), dp(9), dp(10), dp(9));
        pill.setElevation(dp(16));

        GradientDrawable bg = new GradientDrawable();
        bg.setColor(0xF50D1017);
        bg.setCornerRadius(dp(28));
        bg.setStroke(dp(1), (accent & 0x00FFFFFF) | 0x7A000000);
        pill.setBackground(bg);

        // 左侧真实应用图标
        int iconSize = dp(34);
        ImageView iv = new ImageView(this);
        Bitmap bmp = null;
        if (iconPath != null && !iconPath.isEmpty() && new File(iconPath).isFile()) {
            bmp = BitmapFactory.decodeFile(iconPath);
        }
        if (bmp != null) {
            iv.setImageBitmap(bmp);
        } else {
            iv.setImageResource(R.drawable.ic_bili);
        }
        iv.setScaleType(ImageView.ScaleType.CENTER_CROP);
        iv.setClipToOutline(true);
        final int iconRadius = dp(9);
        iv.setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View view, Outline outline) {
                outline.setRoundRect(0, 0, view.getWidth(), view.getHeight(), iconRadius);
            }
        });
        LinearLayout.LayoutParams ilp = new LinearLayout.LayoutParams(iconSize, iconSize);
        ilp.setMarginEnd(dp(10));
        pill.addView(iv, ilp);

        // 中间标题与副标题
        LinearLayout textCol = new LinearLayout(this);
        textCol.setOrientation(LinearLayout.VERTICAL);
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        tlp.setMarginEnd(dp(8));

        TextView tvTitle = new TextView(this);
        tvTitle.setText(title);
        tvTitle.setTextColor(0xFFF6F8FC);
        tvTitle.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f);
        tvTitle.setTypeface(Typeface.DEFAULT_BOLD);
        tvTitle.setSingleLine(true);
        tvTitle.setEllipsize(TextUtils.TruncateAt.END);
        textCol.addView(tvTitle);

        TextView tvSub = new TextView(this);
        tvSub.setText(sub);
        tvSub.setTextColor(0xFFA9B4C8);
        tvSub.setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.2f);
        tvSub.setSingleLine(true);
        tvSub.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams slp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        slp.topMargin = dp(1.5f);
        textCol.addView(tvSub, slp);
        pill.addView(textCol, tlp);

        // 右侧跳转按钮
        TextView btnOpen = new TextView(this);
        btnOpen.setText(cta);
        btnOpen.setTextColor(Color.WHITE);
        btnOpen.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f);
        btnOpen.setTypeface(Typeface.DEFAULT_BOLD);
        btnOpen.setGravity(Gravity.CENTER);
        btnOpen.setSingleLine(true);
        btnOpen.setPadding(dp(12), dp(6), dp(12), dp(6));
        GradientDrawable cbg = new GradientDrawable();
        cbg.setColor(accent);
        cbg.setCornerRadius(dp(16));
        btnOpen.setBackground(cbg);
        LinearLayout.LayoutParams blp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT);
        blp.setMarginEnd(dp(6));
        pill.addView(btnOpen, blp);

        // 关闭圆钮
        TextView btnClose = new TextView(this);
        btnClose.setText("×");
        btnClose.setTextColor(0xDDF0F4FF);
        btnClose.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        btnClose.setGravity(Gravity.CENTER);
        GradientDrawable xbg = new GradientDrawable();
        xbg.setColor(0x24FFFFFF);
        xbg.setCornerRadius(dp(13));
        btnClose.setBackground(xbg);
        int xSize = dp(26);
        pill.addView(btnClose, new LinearLayout.LayoutParams(xSize, xSize));

        WindowManager.LayoutParams lp = new WindowManager.LayoutParams(
            maxWidth,
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
                | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
                | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN
                | WindowManager.LayoutParams.FLAG_LAYOUT_NO_LIMITS
                | WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
            PixelFormat.TRANSLUCENT
        );
        lp.gravity = Gravity.TOP | Gravity.CENTER_HORIZONTAL;
        lp.y = statusBarTop();
        if (Build.VERSION.SDK_INT >= 28) {
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
        }

        View.OnClickListener openAction = v -> {
            openTarget(deepUrl, webUrl, pkg);
            dismissNow(true);
        };
        pill.setOnClickListener(openAction);
        btnOpen.setOnClickListener(openAction);
        btnClose.setOnClickListener(v -> dismissNow(true));

        // 支持上滑快速收起
        final float[] downY = new float[1];
        pill.setOnTouchListener((v, ev) -> {
            if (ev.getAction() == MotionEvent.ACTION_DOWN) {
                downY[0] = ev.getRawY();
            } else if (ev.getAction() == MotionEvent.ACTION_UP) {
                if (downY[0] - ev.getRawY() > dp(22)) {
                    dismissNow(true);
                    return true;
                }
            }
            return false;
        });

        try {
            wm.addView(pill, lp);
            curView = pill;
            pill.setAlpha(0f);
            pill.setTranslationY(-dp(28));
            pill.setScaleX(0.78f);
            pill.setScaleY(0.78f);
            pill.animate()
                .alpha(1f)
                .translationY(0f)
                .scaleX(1f)
                .scaleY(1f)
                .setDuration(260)
                .setInterpolator(new OvershootInterpolator(0.95f))
                .start();

            autoDismissTask = () -> dismissNow(true);
            handler.postDelayed(autoDismissTask, timeoutMs);
            Log.i(TAG, "capsule shown for " + webUrl);
        } catch (Throwable t) {
            Log.e(TAG, "addView failed: " + t);
            stopSelf();
        }
    }

    @Override
    public void onDestroy() {
        removeCurImmediate();
        super.onDestroy();
    }
}
