// TEST DATA ONLY: made-up rooms for demos and local testing, no TrakCare needed.
//   Connect:    set Display:DataSource to "Sample"
//   Disconnect: set it back to "TrakCare" or "Api"
//   Remove:     delete this file. Nothing else needs changing.
using System.Runtime.CompilerServices;

internal static class SampleDataPlugIn
{
    /// <summary>Adds "Sample" to the data source choices when the app starts.</summary>
    [ModuleInitializer]
    internal static void Register() => DisplaySources.PlugIns["Sample"] = options => new SampleSource(options);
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
