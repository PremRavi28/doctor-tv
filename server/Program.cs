using System.Collections.Concurrent;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.HttpOverrides;
using Microsoft.Extensions.Options;

var builder = WebApplication.CreateBuilder(args);

builder.WebHost.ConfigureKestrel(k => k.AddServerHeader = false);
builder.Services.Configure<DisplayOptions>(builder.Configuration.GetSection("Display"));
builder.Services.AddHttpClient("source");
builder.Services.AddSingleton<IDisplaySource>(DisplaySources.Create);
builder.Services.AddSingleton<DisplayService>();
builder.Services.AddSingleton<PhotoService>();
builder.Services.Configure<ForwardedHeadersOptions>(o =>
{
    // OpenShift terminates TLS at the router; trust its X-Forwarded-* headers.
    o.ForwardedHeaders = ForwardedHeaders.XForwardedFor | ForwardedHeaders.XForwardedProto;
    o.KnownIPNetworks.Clear();
    o.KnownProxies.Clear();
});

var app = builder.Build();

app.UseForwardedHeaders();
app.UseExceptionHandler(error => error.Run(ctx =>
{
    ctx.Response.StatusCode = StatusCodes.Status500InternalServerError;
    return ctx.Response.WriteAsJsonAsync(new { error = "unavailable" });
}));

var options = app.Services.GetRequiredService<IOptions<DisplayOptions>>().Value;
var contentSecurityPolicy = SecurityHeaders.BuildCsp(app.Environment.WebRootPath, options.FrameAncestors);
app.Use(async (ctx, next) =>
{
    SecurityHeaders.Apply(ctx.Response.Headers, contentSecurityPolicy);
    // Default: always re-check, so TVs pick up new releases of the page. Hashed assets override below.
    ctx.Response.Headers.CacheControl = "no-cache";
    await next();
});

app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    OnPrepareResponse = ctx =>
    {
        if (ctx.Context.Request.Path.StartsWithSegments("/assets"))
            ctx.Context.Response.Headers.CacheControl = "public, max-age=31536000, immutable";
    }
});

app.MapGet("/health", () => Results.Ok(new { status = "ok" }));

app.MapGet("/api/display", async (string? hosp, string? roomno, DisplayService display, HttpContext ctx) =>
{
    ctx.Response.Headers.CacheControl = "no-store";
    if (!LinkInput.IsValidId(hosp) || !LinkInput.IsValidId(roomno))
        return Results.BadRequest(new { error = "invalid input" });

    var envelope = await display.GetAsync(hosp!, roomno!);
    return envelope is null
        ? Results.Json(new { error = "unavailable" }, statusCode: StatusCodes.Status503ServiceUnavailable)
        : Results.Json(envelope);
});

app.MapGet("/api/photo/{code}", async (string code, PhotoService photos, HttpContext ctx) =>
{
    if (!LinkInput.IsValidDoctorCode(code)) return Results.NotFound();

    var photo = await photos.GetAsync(code);
    // Missing photos are re-checked sooner, so a newly uploaded photo appears the same day.
    ctx.Response.Headers.CacheControl = photo is null ? "public, max-age=300" : "public, max-age=3600";
    return photo is null ? Results.NotFound() : Results.Bytes(photo.Value.Bytes, photo.Value.ContentType);
});

// Browser check to open on a real TV.
app.MapGet("/test", (IWebHostEnvironment env) =>
{
    var page = Path.Combine(env.WebRootPath ?? "", "test.html");
    return File.Exists(page) ? Results.File(page, "text/html; charset=utf-8") : Results.NotFound();
});

app.MapFallback("/api/{**rest}", () => Results.NotFound());
app.MapFallbackToFile("index.html");

app.Run();

// ---------- Settings ----------

public sealed class DisplayOptions
{
    public string DataSource { get; set; } = "Sample";
    public string TrakCareUrl { get; set; } = "";
    public string ApiUrl { get; set; } = "";
    /// <summary>
    /// Optional override for the doctor photo folder. Empty = the old page's location on the
    /// TrakCare server: &lt;TrakCareUrl host&gt;/trakcare/web/custom/TRAK/csp/reports/images/CODE.JPG
    /// </summary>
    public string PhotoBaseUrl { get; set; } = "";

    private const string TrakCarePhotoPath = "/trakcare/web/custom/TRAK/csp/reports/images";

    public string PhotoFolder()
    {
        if (!string.IsNullOrWhiteSpace(PhotoBaseUrl)) return PhotoBaseUrl.TrimEnd('/');
        return Uri.TryCreate(TrakCareUrl, UriKind.Absolute, out var trak)
            ? trak.GetLeftPart(UriPartial.Authority) + TrakCarePhotoPath
            : "";
    }
    public int TimeoutSeconds { get; set; } = 5;
    public int RefreshSeconds { get; set; } = 10;
    public int NowCallingSeconds { get; set; } = 8;
    public int CacheSeconds { get; set; } = 5;
    public int UtcOffsetMinutes { get; set; } = 330;
    public string FrameAncestors { get; set; } = "'self'";

    public DateTime HospitalNow() => DateTime.UtcNow.AddMinutes(UtcOffsetMinutes);
}

// ---------- Data shape shared with the React app ----------

public sealed record DisplayData(
    string Room,
    string HospitalName,
    Doctor? Doctor,
    IReadOnlyList<Patient> Patients,
    IReadOnlyList<Doctor> Doctors);

public sealed record Doctor(
    string Code,
    string Name,
    string Department,
    string Qualification,
    string PhotoUrl,
    IReadOnlyList<ScheduleDay> Schedule);

/// <summary>Day is MON..SUN; each slot is "HH:mm-HH:mm" (24 h).</summary>
public sealed record ScheduleDay(string Day, IReadOnlyList<string> Slots);

/// <summary>Time is "HH:mm" (24 h). Status is one of: inside, next, waiting.</summary>
public sealed record Patient(string HospitalNo, string Time, string Status);

public sealed record DisplayEnvelope(
    DisplayData Display,
    bool Stale,
    long UpdatedAtMs,
    long ServerTimeMs,
    int UtcOffsetMinutes,
    int RefreshSeconds,
    int NowCallingSeconds);

// ---------- Link input validation ----------

public static partial class LinkInput
{
    [GeneratedRegex("^[A-Za-z0-9_-]{1,20}$")]
    private static partial Regex IdPattern();

    [GeneratedRegex("^[A-Za-z0-9]{1,30}$")]
    private static partial Regex DoctorCodePattern();

    public static bool IsValidId(string? value) => value is not null && IdPattern().IsMatch(value);

    public static bool IsValidDoctorCode(string? value) => value is not null && DoctorCodePattern().IsMatch(value);
}

// ---------- TrakCare: what doctortvdata.csp returns ----------

/// <summary>
/// Raw room facts from TrakCare. The CSP only collects data; the queue rules
/// (time window, inside / next / waiting, max rows) live in <see cref="TrakCareMapper"/>.
/// </summary>
public sealed record TrakCareRoom(
    string? HospitalName,
    TrakCareDoctor? Doctor,
    List<TrakCareAppointment>? Appointments,
    List<TrakCareDoctor>? RoomDoctors);

public sealed record TrakCareDoctor(
    string? Code,
    string? Name,
    string? Department,
    string? Qualification,
    List<ScheduleDay>? Schedule);

/// <summary>One booked appointment (status "A", not checked out). Started = consultation start time is set.</summary>
public sealed record TrakCareAppointment(string? HospitalNo, string? Time, bool Started);

public static class TrakCareMapper
{
    public const int MaxPatients = 6;
    public const int MaxInside = 2;
    private static readonly TimeSpan Window = TimeSpan.FromHours(3);

    public static DisplayData ToDisplay(TrakCareRoom raw, string room, DateTime hospitalNow) => new(
        room,
        raw.HospitalName ?? "",
        ToDoctor(raw.Doctor),
        ToPatients(raw.Appointments ?? [], hospitalNow.TimeOfDay),
        (raw.RoomDoctors ?? []).Select(ToDoctor).OfType<Doctor>().ToList());

    /// <summary>
    /// Everyone started is INSIDE (fixes the old "2nd inside shown as Next" bug), the earliest
    /// not-started is NEXT, the rest WAITING. Only the latest two inside are kept, in case one
    /// was never checked out.
    /// </summary>
    public static List<Patient> ToPatients(IEnumerable<TrakCareAppointment> appointments, TimeSpan now)
    {
        var inWindow = appointments
            .Where(a => !string.IsNullOrWhiteSpace(a.HospitalNo))
            .Select(a => (Appt: a, Time: ParseTime(a.Time)))
            .Where(x => x.Time is { } t && (t - now).Duration() <= Window)
            .OrderBy(x => x.Time)
            .ToList();

        var inside = inWindow.Where(x => x.Appt.Started).TakeLast(MaxInside)
            .Select(x => new Patient(x.Appt.HospitalNo!.Trim(), Format(x.Time!.Value), "inside"));
        var queue = inWindow.Where(x => !x.Appt.Started)
            .Select((x, i) => new Patient(x.Appt.HospitalNo!.Trim(), Format(x.Time!.Value), i == 0 ? "next" : "waiting"));

        return inside.Concat(queue).Take(MaxPatients).ToList();
    }

    private static Doctor? ToDoctor(TrakCareDoctor? d)
    {
        if (d is null || string.IsNullOrWhiteSpace(d.Name)) return null;
        var code = (d.Code ?? "").Trim().ToUpperInvariant();
        var photoUrl = LinkInput.IsValidDoctorCode(code) ? "/api/photo/" + code : "";
        return new Doctor(
            code,
            TextFormat.PersonName(d.Name),
            TextFormat.Department(d.Department),
            (d.Qualification ?? "").Trim(),
            photoUrl,
            ScheduleFormat.Week(d.Schedule));
    }

    private static TimeSpan? ParseTime(string? value) =>
        TimeSpan.TryParseExact((value ?? "").Trim(), ["hh\\:mm", "h\\:mm", "hh\\:mm\\:ss"], null, out var t) ? t : null;

    private static string Format(TimeSpan t) => t.ToString("hh\\:mm");
}

/// <summary>TrakCare stores names in capitals; the screens use normal case. Mixed-case text is left alone.</summary>
public static class TextFormat
{
    private static readonly System.Globalization.TextInfo Title = System.Globalization.CultureInfo.InvariantCulture.TextInfo;
    private static readonly HashSet<string> SmallWords = ["AND", "OF", "&"];

    /// <summary>"DR RAVI KUMAR" -> "Dr. Ravi Kumar"</summary>
    public static string PersonName(string? value)
    {
        var words = Words(value);
        if (!IsAllCaps(words)) return string.Join(' ', words);
        return string.Join(' ', words.Select(w => w is "DR" or "DR." ? "Dr." : Title.ToTitleCase(w.ToLowerInvariant())));
    }

    /// <summary>"ORTHOPAEDICS" -> "Orthopaedics"; short codes like ENT and ICU stay as they are.</summary>
    public static string Department(string? value)
    {
        var words = Words(value);
        if (!IsAllCaps(words)) return string.Join(' ', words);
        return string.Join(' ', words.Select(w =>
            SmallWords.Contains(w) ? w.ToLowerInvariant()
            : w.Length <= 3 ? w
            : Title.ToTitleCase(w.ToLowerInvariant())));
    }

    private static string[] Words(string? value) =>
        (value ?? "").Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    private static bool IsAllCaps(string[] words) =>
        words.Any(w => w.Any(char.IsLetter)) && !words.Any(w => w.Any(char.IsLower));
}

/// <summary>
/// Reads the weekly schedule in whatever form TrakCare gives it and returns
/// days as MON..SUN and slots as "HH:mm-HH:mm" (24 h). Anything unreadable is dropped.
/// </summary>
public static partial class ScheduleFormat
{
    private static readonly string[] Days = ["MON", "TUE", "WED", "THU", "FRI", "SAT", "SUN"];

    // 9-1, 9:00-13:00, 09.00 AM - 01.00 PM, 9am to 1pm, 0900-1300
    [GeneratedRegex(@"^\s*(\d{1,2})(?:[:.]?(\d{2}))?\s*([AaPp])?\.?[Mm]?\.?\s*(?:-|–|to|TO|To)\s*(\d{1,2})(?:[:.]?(\d{2}))?\s*([AaPp])?\.?[Mm]?\.?\s*$")]
    private static partial Regex SlotPattern();

    public static List<ScheduleDay> Week(IEnumerable<ScheduleDay>? days) =>
        (days ?? [])
            .Select(d => (Day: Day(d?.Day), Slots: (d?.Slots ?? []).Select(Slot).OfType<string>().ToList()))
            .Where(d => d.Day is not null)
            .GroupBy(d => d.Day!)
            .Select(g => new ScheduleDay(g.Key, g.SelectMany(d => d.Slots).Distinct().ToList()))
            .ToList();

    /// <summary>"Monday" / "MON" / "mon." -> "MON"; unknown -> null.</summary>
    public static string? Day(string? value)
    {
        var letters = new string((value ?? "").Where(char.IsLetter).ToArray()).ToUpperInvariant();
        return letters.Length >= 3 && Days.Contains(letters[..3]) ? letters[..3] : null;
    }

    public static string? Slot(string? value)
    {
        var m = SlotPattern().Match(value ?? "");
        if (!m.Success) return null;

        var endMarker = m.Groups[6].Value;
        var end = Minutes(m.Groups[4].Value, m.Groups[5].Value, endMarker);
        var start = Minutes(m.Groups[1].Value, m.Groups[2].Value, m.Groups[3].Value);
        // "9 - 1 PM": a start without AM/PM takes the end's marker when that keeps it before the end.
        if (m.Groups[3].Value.Length == 0 && endMarker.Length > 0)
        {
            var shared = Minutes(m.Groups[1].Value, m.Groups[2].Value, endMarker);
            start = shared < end ? shared : Minutes(m.Groups[1].Value, m.Groups[2].Value, "A");
        }

        return start is { } s && end is { } e && e > s ? $"{s / 60:00}:{s % 60:00}-{e / 60:00}:{e % 60:00}" : null;
    }

    private static int? Minutes(string hours, string minutes, string marker)
    {
        var h = int.Parse(hours);
        var m = minutes.Length > 0 ? int.Parse(minutes) : 0;
        if (marker.Length > 0)
        {
            if (h is < 1 or > 12) return null;
            h = h % 12 + (char.ToUpperInvariant(marker[0]) == 'P' ? 12 : 0);
        }
        return h <= 23 && m <= 59 ? h * 60 + m : null;
    }
}

// ---------- Data sources ----------

public interface IDisplaySource
{
    Task<DisplayData> FetchAsync(string hosp, string room, CancellationToken ct);
}

public static class DisplaySources
{
    public static IDisplaySource Create(IServiceProvider services)
    {
        var options = services.GetRequiredService<IOptions<DisplayOptions>>().Value;
        var http = services.GetRequiredService<IHttpClientFactory>();
        return options.DataSource.Trim().ToLowerInvariant() switch
        {
            "trakcare" => new TrakCareSource(http, options),
            "api" => new ApiSource(http, options),
            "sample" => new SampleSource(options),
            var other => throw new InvalidOperationException($"Unknown Display:DataSource '{other}'."),
        };
    }

    public static async Task<T> GetJsonAsync<T>(IHttpClientFactory http, string baseUrl, string hosp, string room, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(baseUrl))
            throw new InvalidOperationException("Data source URL is not configured.");

        var separator = baseUrl.Contains('?') ? '&' : '?';
        var url = $"{baseUrl}{separator}hosp={Uri.EscapeDataString(hosp)}&roomno={Uri.EscapeDataString(room)}";
        var data = await http.CreateClient("source").GetFromJsonAsync<T>(url, JsonSerializerOptions.Web, ct);
        return data ?? throw new InvalidDataException("Empty response from data source.");
    }
}

/// <summary>Calls doctortvdata.csp on TrakCare.</summary>
public sealed class TrakCareSource(IHttpClientFactory http, DisplayOptions options) : IDisplaySource
{
    public async Task<DisplayData> FetchAsync(string hosp, string room, CancellationToken ct)
    {
        var raw = await DisplaySources.GetJsonAsync<TrakCareRoom>(http, options.TrakCareUrl, hosp, room, ct);
        return TrakCareMapper.ToDisplay(raw, room, options.HospitalNow());
    }
}

/// <summary>
/// The API team's service. It returns the same room facts as doctortvdata.csp
/// (<see cref="TrakCareRoom"/>: hospitalName, doctor, appointments, roomDoctors), so switching
/// from TrakCare to the API is a settings change only. The same queue rules apply to both.
/// </summary>
public sealed class ApiSource(IHttpClientFactory http, DisplayOptions options) : IDisplaySource
{
    public async Task<DisplayData> FetchAsync(string hosp, string room, CancellationToken ct)
    {
        var raw = await DisplaySources.GetJsonAsync<TrakCareRoom>(http, options.ApiUrl, hosp, room, ct);
        return TrakCareMapper.ToDisplay(raw, room, options.HospitalNow());
    }
}

/// <summary>
/// TrakCare-shaped sample data for local work, run through the real TrakCareMapper.
/// The room number picks the scenario, e.g. ?hosp=1&amp;roomno=13.
/// </summary>
public sealed class SampleSource(DisplayOptions options) : IDisplaySource
{
    private const string Hospital = "Manipal Hospital Whitefield";

    public Task<DisplayData> FetchAsync(string hosp, string room, CancellationToken ct)
    {
        var now = options.HospitalNow();
        if (room == "19" && now.Second / 30 % 2 == 1)
            throw new HttpRequestException("Sample outage (room 19 fails every other 30 s).");

        return Task.FromResult(TrakCareMapper.ToDisplay(Build(room, now), room, now));
    }

    private static TrakCareRoom Build(string room, DateTime now)
    {
        var doctor = SampleDoctor("MHWDC001", "Dr. Ravi Kumar", "Orthopaedics", "MBBS, MS (Ortho)", now);
        return room switch
        {
            "12" => Room(doctor, Queue(now, started: 1, total: 8)),
            "13" => Room(doctor, Queue(now, started: 0, total: 5)),
            "14" => Room(doctor, Queue(now, started: 1, total: 3)),
            "15" => Room(doctor, Queue(now, started: 1, total: 1)),
            "16" => Room(doctor, Queue(now, started: 2, total: 6)),
            "17" => Room(doctor with { Name = "Dr. Venkatanarasimha Raghavendra Subramanian" }, Queue(now, started: 1, total: 6)),
            // Moves the queue on every 30 s so the "now calling" takeover can be watched.
            "18" => Room(doctor, Queue(now, started: 1 + (int)(now.TimeOfDay.TotalSeconds / 30 % 4), total: 6, insideMax: 1)),
            "19" => Room(doctor, Queue(now, started: 1, total: 6)),
            "20" => Room(doctor with { Schedule = BoardWeek(now, SlotAround(now)) }, []),
            "21" => Room(doctor with { Schedule = BoardWeek(now, null) }, []),
            "22" => Room(doctor with { Schedule = BoardWeek(now, SlotBefore(now)) }, []),
            "30" => new TrakCareRoom(Hospital, null, [], RoomDoctors(3, now)),
            "31" => new TrakCareRoom(Hospital, null, [], RoomDoctors(6, now)),
            "32" => new TrakCareRoom(Hospital, null, [], RoomDoctors(2, now)),
            "33" => new TrakCareRoom(Hospital, null, [], RoomDoctors(4, now)),
            _ => new TrakCareRoom(Hospital, null, [], []),
        };
    }

    private static TrakCareRoom Room(TrakCareDoctor doctor, List<TrakCareAppointment> appointments) =>
        new(Hospital, doctor, appointments, []);

    /// <summary>
    /// Appointments every 15 min around now. The first <paramref name="started"/> have started;
    /// any beyond <paramref name="insideMax"/> are treated as already checked out (dropped).
    /// </summary>
    private static List<TrakCareAppointment> Queue(DateTime now, int started, int total, int insideMax = TrakCareMapper.MaxInside)
    {
        var first = new DateTime(now.Year, now.Month, now.Day, now.Hour, now.Minute / 15 * 15, 0).AddMinutes(-15 * started);
        var checkedOut = Math.Max(0, started - insideMax);
        return Enumerable.Range(checkedOut, total - checkedOut)
            .Select(i => new TrakCareAppointment($"MHW{10001 + i}", first.AddMinutes(15 * i).ToString("HH:mm"), Started: i < started))
            .ToList();
    }

    private static TrakCareDoctor SampleDoctor(string code, string name, string dept, string qual, DateTime now)
    {
        // Works today and every second day after, so "today's session" and "next session" both have data.
        var week = Enumerable.Range(0, 7)
            .Select(offset => now.AddDays(offset))
            .Where((_, offset) => offset % 2 == 0)
            .Select(d => new ScheduleDay(d.DayOfWeek.ToString()[..3].ToUpperInvariant(), ["09:00-13:00"]))
            .ToList();
        return new TrakCareDoctor(code, name, dept, qual, week);
    }

    /// <summary>The week from the design board, with today's slot replaced by <paramref name="todaySlot"/> (none = not in today).</summary>
    private static List<ScheduleDay> BoardWeek(DateTime now, string? todaySlot)
    {
        var board = new Dictionary<string, List<string>>
        {
            ["MON"] = ["09:00-13:00"],
            ["WED"] = ["09:00-13:00", "16:00-18:00"],
            ["FRI"] = ["09:00-13:00"],
            ["SAT"] = ["10:00-12:00"],
        };
        var today = now.DayOfWeek.ToString()[..3].ToUpperInvariant();
        board.Remove(today);
        if (todaySlot is not null) board[today] = [todaySlot];
        return board.Select(d => new ScheduleDay(d.Key, d.Value)).ToList();
    }

    /// <summary>A session running now: from the last hour to 3 hours ahead.</summary>
    private static string SlotAround(DateTime now)
    {
        var start = Math.Max(0, now.Hour - 1);
        return $"{start:00}:00-{Math.Min(23, start + 4):00}:{(start + 4 > 23 ? 59 : 0):00}";
    }

    /// <summary>A session that ended about an hour ago.</summary>
    private static string SlotBefore(DateTime now)
    {
        var end = Math.Max(1, now.Hour - 1);
        return $"{Math.Max(0, end - 4):00}:00-{end:00}:00";
    }

    private static List<TrakCareDoctor> RoomDoctors(int count, DateTime now)
    {
        string[][] people =
        [
            ["MHWDC011", "Dr. Ananya Rao", "Cardiology", "MBBS, MD, DM (Cardiology)"],
            ["MHWDC012", "Dr. Suresh Menon", "General Medicine", "MBBS, MD"],
            ["MHWDC013", "Dr. Kavitha Reddy", "Dermatology", "MBBS, DVD"],
            ["MHWDC014", "Dr. Arjun Shetty", "ENT", "MBBS, MS (ENT)"],
            ["MHWDC015", "Dr. Meera Iyer", "Paediatrics", "MBBS, MD (Paed)"],
            ["MHWDC016", "Dr. Farhan Ali", "Neurology", "MBBS, MD, DM (Neuro)"],
        ];
        return people.Take(count).Select(p => SampleDoctor(p[0], p[1], p[2], p[3], now)).ToList();
    }
}

// ---------- Cache + last good data ----------

/// <summary>
/// Shares one upstream call per room across all TVs (short cache + in-flight de-duplication)
/// and keeps the last good answer so a source outage never blanks the screens.
/// </summary>
public sealed class DisplayService(IDisplaySource source, IOptions<DisplayOptions> settings, ILogger<DisplayService> log)
{
    private const int MaxRooms = 5000;

    private readonly DisplayOptions _options = settings.Value;
    private readonly ConcurrentDictionary<string, Lazy<Task<DisplayEnvelope?>>> _inFlight = new();
    private readonly ConcurrentDictionary<string, (DisplayData Data, DateTimeOffset FetchedAt)> _lastGood = new();

    public async Task<DisplayEnvelope?> GetAsync(string hosp, string room)
    {
        var key = $"{hosp.ToUpperInvariant()}|{room.ToUpperInvariant()}";
        var cacheFor = TimeSpan.FromSeconds(Math.Clamp(_options.CacheSeconds, 0, 60));

        if (_lastGood.TryGetValue(key, out var good) && DateTimeOffset.UtcNow - good.FetchedAt < cacheFor)
            return Wrap(good.Data, good.FetchedAt, stale: false);

        var call = _inFlight.GetOrAdd(key, _ => new Lazy<Task<DisplayEnvelope?>>(() => FetchAndRememberAsync(key, hosp, room)));
        try
        {
            return await call.Value;
        }
        finally
        {
            _inFlight.TryRemove(new KeyValuePair<string, Lazy<Task<DisplayEnvelope?>>>(key, call));
        }
    }

    private async Task<DisplayEnvelope?> FetchAndRememberAsync(string key, string hosp, string room)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(Math.Clamp(_options.TimeoutSeconds, 1, 30)));
        try
        {
            var data = Normalize(await source.FetchAsync(hosp, room, timeout.Token), room);
            var now = DateTimeOffset.UtcNow;
            if (_lastGood.ContainsKey(key) || _lastGood.Count < MaxRooms)
                _lastGood[key] = (data, now);
            return Wrap(data, now, stale: false);
        }
        catch (Exception ex)
        {
            log.LogWarning("Data source failed for {Key}: {Error}", key, ex.Message);
            return _lastGood.TryGetValue(key, out var good) ? Wrap(good.Data, good.FetchedAt, stale: true) : null;
        }
    }

    private DisplayEnvelope Wrap(DisplayData data, DateTimeOffset fetchedAt, bool stale) => new(
        data,
        stale,
        fetchedAt.ToUnixTimeMilliseconds(),
        DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        _options.UtcOffsetMinutes,
        Math.Clamp(_options.RefreshSeconds, 5, 300),
        Math.Clamp(_options.NowCallingSeconds, 3, 30));

    /// <summary>Upstream JSON may have nulls or junk; give the screen safe, bounded values.</summary>
    private static DisplayData Normalize(DisplayData raw, string room)
    {
        static string Clean(string? s, int max = 120)
        {
            var trimmed = (s ?? "").Trim();
            return trimmed.Length > max ? trimmed[..max] : trimmed;
        }

        static Doctor? CleanDoctor(Doctor? d) => d is null || string.IsNullOrWhiteSpace(d.Name) ? null : new Doctor(
            Clean(d.Code, 30), Clean(d.Name), Clean(d.Department), Clean(d.Qualification, 200), Clean(d.PhotoUrl, 300),
            (d.Schedule ?? []).Take(7).Select(s => new ScheduleDay(Clean(s.Day, 3).ToUpperInvariant(), (s.Slots ?? []).Take(4).Select(x => Clean(x, 40)).ToList())).ToList());

        var patients = (raw.Patients ?? [])
            .Where(p => !string.IsNullOrWhiteSpace(p?.HospitalNo))
            .Select(p => new Patient(Clean(p.HospitalNo, 30), Clean(p.Time, 10), p.Status?.Trim().ToLowerInvariant() switch
            {
                "inside" => "inside",
                "next" => "next",
                _ => "waiting",
            }))
            .Take(TrakCareMapper.MaxPatients)
            .ToList();

        return new DisplayData(
            Clean(string.IsNullOrWhiteSpace(raw.Room) ? room : raw.Room, 20),
            Clean(raw.HospitalName),
            CleanDoctor(raw.Doctor),
            patients,
            (raw.Doctors ?? []).Select(CleanDoctor).OfType<Doctor>().Take(20).ToList());
    }
}

// ---------- Doctor photos ----------

/// <summary>
/// Fetches doctor photos from TrakCare so TVs only ever talk to this server (one origin, strict CSP).
/// Photos are cached in memory; only real JPEG/PNG bytes are passed on.
/// </summary>
public sealed class PhotoService(IHttpClientFactory http, IOptions<DisplayOptions> settings, ILogger<PhotoService> log)
{
    private const int MaxBytes = 2 * 1024 * 1024;
    private const int MaxCached = 2000;
    private static readonly TimeSpan FoundFor = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan MissingFor = TimeSpan.FromMinutes(5);

    private readonly DisplayOptions _options = settings.Value;
    private readonly ConcurrentDictionary<string, (Photo? Photo, DateTimeOffset Until)> _cache = new();

    public readonly record struct Photo(byte[] Bytes, string ContentType);

    public async Task<Photo?> GetAsync(string code)
    {
        code = code.ToUpperInvariant();
        if (_cache.TryGetValue(code, out var hit) && hit.Until > DateTimeOffset.UtcNow) return hit.Photo;
        if (_options.PhotoFolder().Length == 0) return null;

        // The old page tried CODE.JPG first, then CODE.jpg (the file server is case-sensitive).
        var photo = await TryFetchAsync(code + ".JPG") ?? await TryFetchAsync(code + ".jpg");
        if (_cache.Count >= MaxCached) _cache.Clear();
        _cache[code] = (photo, DateTimeOffset.UtcNow + (photo is null ? MissingFor : FoundFor));
        return photo;
    }

    private async Task<Photo?> TryFetchAsync(string fileName)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(Math.Clamp(_options.TimeoutSeconds, 1, 30)));
        try
        {
            var url = _options.PhotoFolder() + "/" + fileName;
            using var response = await http.CreateClient("source").GetAsync(url, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode || response.Content.Headers.ContentLength > MaxBytes) return null;

            var bytes = await ReadLimitedAsync(await response.Content.ReadAsStreamAsync(timeout.Token), timeout.Token);
            var type = bytes is null ? null : ImageType(bytes);
            return type is null ? null : new Photo(bytes!, type);
        }
        catch (Exception ex)
        {
            log.LogWarning("Photo fetch failed for {File}: {Error}", fileName, ex.Message);
            return null;
        }
    }

    private static async Task<byte[]?> ReadLimitedAsync(Stream stream, CancellationToken ct)
    {
        using var buffer = new MemoryStream();
        var chunk = new byte[81920];
        int read;
        while ((read = await stream.ReadAsync(chunk, ct)) > 0)
        {
            if (buffer.Length + read > MaxBytes) return null;
            buffer.Write(chunk, 0, read);
        }
        return buffer.ToArray();
    }

    private static string? ImageType(byte[] b) =>
        b.Length > 4 && b[0] == 0xFF && b[1] == 0xD8 ? "image/jpeg"
        : b.Length > 8 && b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47 ? "image/png"
        : null;
}

// ---------- Security headers ----------

public static partial class SecurityHeaders
{
    [GeneratedRegex(@"<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)</script>", RegexOptions.IgnoreCase)]
    private static partial Regex InlineScript();

    /// <summary>
    /// The legacy-browser build injects small inline loader scripts; allow exactly those by hash
    /// instead of opening up 'unsafe-inline'.
    /// </summary>
    public static string BuildCsp(string? webRoot, string frameAncestors)
    {
        var hashes = new List<string>();
        foreach (var pageName in new[] { "index.html", "test.html" })
        {
            var pagePath = webRoot is null ? null : Path.Combine(webRoot, pageName);
            if (pagePath is null || !File.Exists(pagePath)) continue;
            foreach (Match m in InlineScript().Matches(File.ReadAllText(pagePath)))
            {
                if (m.Groups[1].Value.Length == 0) continue;
                var hash = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(m.Groups[1].Value)));
                hashes.Add($"'sha256-{hash}'");
            }
        }

        var scriptSrc = string.Join(' ', new[] { "'self'" }.Concat(hashes.Distinct()));
        var csp = $"default-src 'self'; script-src {scriptSrc}; style-src 'self'; img-src 'self' data:; " +
                  $"font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'none'";

        // Empty FrameAncestors = no embedding rule at all, for TV apps that frame the page from
        // origins a list can't express (file://, custom app schemes).
        return string.IsNullOrWhiteSpace(frameAncestors) ? csp : $"{csp}; frame-ancestors {frameAncestors.Trim()}";
    }

    public static void Apply(IHeaderDictionary headers, string csp)
    {
        headers.ContentSecurityPolicy = csp;
        headers.StrictTransportSecurity = "max-age=31536000; includeSubDomains";
        headers.XContentTypeOptions = "nosniff";
        headers["Referrer-Policy"] = "no-referrer";
        headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()";
        headers["Cross-Origin-Opener-Policy"] = "same-origin";
    }
}
