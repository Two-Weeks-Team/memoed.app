using System.Windows;

namespace Memoed.Windows;

public partial class App : Application
{
    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 26100))
        {
            MessageBox.Show("Memoed requires Windows 11 build 26100 or later.", "Memoed");
            Shutdown(1);
            return;
        }
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Memoed", "ProductStore-v1");
            MainWindow = new MainWindow(new ProductMemory(root));
            MainWindow.Show();
        }
        catch (Exception)
        {
            MessageBox.Show("Memoed could not unlock its protected library. Close another Memoed window and reopen the app.", "Memoed");
            Shutdown(1);
        }
    }
}
