using System.Globalization;
using System.Text.Json.Nodes;
using System.Windows;

namespace Memoed.Windows;

public partial class MainWindow
{
    private WindowsQuestionConnection? questionConnection;
    private QuestionWorkflow? questionWorkflow;
    private QuestionResult? lastQuestion;
    private Task? questionTask;
    private Task<QuestionRevocation>? correctionWithdrawal;
    private string? correctingSourceId;
    private bool questionKeyUsed;

    private void LoadQuestionInput()
    {
        try
        {
            long generation = memory.Generation;
            if (memory.LatestQuestion(generation) is { } run && memory.QuestionRow(run, generation).Read() is { } row)
                QuestionInput.Text = (string?)JsonNode.Parse(row)?["snapshot"]?["state"]?["spec"]?["inputText"] ?? "";
        }
        catch (Exception) { QuestionStatus.Text = "The saved question is unavailable."; }
    }

    private void ConnectQuestion(object sender, RoutedEventArgs e)
    {
        if (questionTask is not null || correctionWithdrawal is not null) return;
        WindowsQuestionConnection? candidate = null;
        ClearQuestionAnswer();
        try
        {
            candidate = new WindowsQuestionConnection();
            var registration = candidate.Registration;
            string destination = $"Workspace {registration.Workspace}\nAuthority {registration.Authority}\nChrome {registration.Chrome}";
            QuestionDestination.Text = destination;
            if (MessageBox.Show(this, destination, "Open registered Chrome workspace?", MessageBoxButton.OKCancel) != MessageBoxResult.OK)
                return;
            candidate.OpenChrome();
            questionConnection?.Dispose();
            questionConnection = candidate;
            candidate = null;
            questionKeyUsed = false;
            long generation = memory.Generation;
            questionWorkflow = new QuestionWorkflow(questionConnection.Host, run => memory.QuestionRow(run, generation),
                memory.ResolveQuestion, () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), $"windows-local-library:{generation}");
            QuestionCode.Text = questionConnection.Code;
            QuestionCode.Visibility = Visibility.Visible;
            AskQuestionButton.IsEnabled = RestoreQuestionButton.IsEnabled = true;
            QuestionStatus.Text = "Enter this one-time key in the registered Chrome page. Leave Chrome connected while you ask.";
        }
        catch (Exception)
        {
            questionConnection?.Dispose();
            questionConnection = null;
            questionWorkflow = null;
            AskQuestionButton.IsEnabled = RestoreQuestionButton.IsEnabled = false;
            QuestionCode.Clear();
            QuestionCode.Visibility = Visibility.Collapsed;
            QuestionStatus.Text = "The registered workspace or its approved sign-in is unavailable.";
        }
        finally { candidate?.Dispose(); }
    }

    private async void AskQuestion(object sender, RoutedEventArgs e)
    {
        if (questionTask is not null || questionKeyUsed || questionWorkflow is not { } workflow || questionConnection is not { } connection) return;
        string input = QuestionInput.Text;
        if (string.IsNullOrWhiteSpace(input)) { QuestionStatus.Text = "Enter a question."; return; }
        var evidence = new List<QuestionEvidence>();
        try
        {
            if (IncludeQuestionSource.IsChecked == true)
            {
                if (Library.SelectedItem is not MemoryEntry { OriginalAccess: { } access, Card: { } card } ||
                    memory.ResolveQuestion(access, card) is not { } source)
                {
                    QuestionStatus.Text = "Search for and select a current verified text original.";
                    return;
                }
                evidence.Add(source);
            }
            var registration = connection.Registration;
            string sourceDescription = evidence.Count == 0 ? "Sources: none" :
                "Selected text original:\n" + (string?)evidence[0].Record["content"]?["body"];
            if (MessageBox.Show(this, $"Workspace {registration.Workspace}\nAuthority {registration.Authority}\nChrome {registration.Chrome}\n\n" +
                $"Question: {input}\n\n{sourceDescription}\n\nAllow cloud analysis for this question?", "Approve question scope",
                MessageBoxButton.OKCancel) != MessageBoxResult.OK) return;
            if (evidence.Any(item => item.Id == correctingSourceId))
            {
                QuestionStatus.Text = "The chosen original is being corrected. Select its current version after saving.";
                return;
            }
            questionKeyUsed = true;
            await TrackQuestion(() => workflow.Ask(input, CultureInfo.CurrentUICulture.TwoLetterISOLanguageName, evidence), true);
        }
        catch (Exception) { QuestionStatus.Text = "The question could not be prepared. Your input is available."; }
    }

    private async void RestoreQuestion(object sender, RoutedEventArgs e)
    {
        if (questionTask is not null || questionWorkflow is not { } workflow) return;
        string? run;
        try { run = memory.LatestQuestion(memory.Generation); }
        catch (Exception) { QuestionStatus.Text = "The saved question is unavailable."; return; }
        if (run is null) { QuestionStatus.Text = "There is no saved question."; return; }
        await TrackQuestion(async () => {
            var restored = await workflow.Restore(run);
            if (restored.Input.Length > 0) QuestionInput.Text = restored.Input;
            return restored;
        }, false);
    }

    private async Task TrackQuestion(Func<Task<QuestionResult>> execute, bool asking)
    {
        ClearQuestionAnswer();
        QuestionStatus.Text = asking ? "Waiting for Chrome to execute the approved question." : "Checking the saved question.";
        ConnectQuestionButton.IsEnabled = AskQuestionButton.IsEnabled = RestoreQuestionButton.IsEnabled = false;
        CancelQuestionButton.IsEnabled = asking;
        try
        {
            var work = execute();
            questionTask = work;
            Render(await work);
        }
        catch (OperationCanceledException) { QuestionStatus.Text = "Question canceled. The input is available."; }
        catch (Exception) { QuestionStatus.Text = "The question result is unavailable. Your input is available."; }
        finally
        {
            questionTask = null;
            ConnectQuestionButton.IsEnabled = RestoreQuestionButton.IsEnabled = true;
            AskQuestionButton.IsEnabled = !questionKeyUsed;
            if (asking) { QuestionCode.Clear(); QuestionCode.Visibility = Visibility.Collapsed; }
            CancelQuestionButton.IsEnabled = false;
        }
    }

    private void Render(QuestionResult result)
    {
        if (result.Selection is { } selected && (selected.Id == correctingSourceId
            || memory.ResolveQuestion(selected.Access, selected.Card) is not { } current
            || !JsonNode.DeepEquals(current.Version, selected.Version)))
            result = result with { Status = "invalidated", Answer = null, Citations = [], Selection = null };
        lastQuestion = result;
        QuestionAnswer.Text = result.Answer ?? "";
        QuestionAnswer.Visibility = result.Answer is null ? Visibility.Collapsed : Visibility.Visible;
        QuestionCitationButton.Visibility = result.Citations.Count == 0 ? Visibility.Collapsed : Visibility.Visible;
        QuestionStatus.Text = result.Status switch {
            "completed" when result.Answer is not null => "Answer available.",
            "partial" when result.Answer is not null => "Partial answer from the available evidence.",
            "expired" => "The question expired. The input is available.",
            "invalidated" => "The answer is unavailable because its approved scope could not be verified.",
            "cancelled" or "cancelling" => "Question canceled. An in-flight result may remain unresolved.",
            "source_corrected" => QuestionStatus.Text,
            "interrupted" => "The earlier question was interrupted. Its execution was not repeated.",
            _ => "The question could not be completed. The input is available.",
        };
    }

    private async void OpenQuestionCitation(object sender, RoutedEventArgs e)
    {
        if (questionTask is not null || questionWorkflow is not { } workflow || lastQuestion is not { } prior) return;
        await TrackQuestion(() => workflow.Restore(prior.RunId), false);
        if (lastQuestion?.Citations is not [var original]) return;
        try
        {
            if (memory.ResolveQuestion(original.Access, original.Card) is not { } current ||
                !JsonNode.DeepEquals(current.Version, original.Version)) { ClearQuestionAnswer(); return; }
            QuestionQuote.Text = current.Quote;
            QuestionQuote.Visibility = Visibility.Visible;
        }
        catch (Exception) { ClearQuestionAnswer(); QuestionStatus.Text = "The cited original has changed or is unavailable."; }
    }

    private async void CancelQuestion(object sender, RoutedEventArgs e) => await CancelActiveQuestion();

    private Task<QuestionRevocation>? WithdrawQuestionForCorrection(string sourceId)
    {
        var withdrawal = questionWorkflow?.FenceCorrection(sourceId);
        if (withdrawal is not null || lastQuestion?.Selection?.Id == sourceId) ClearQuestionAnswer();
        if (withdrawal is not null)
        {
            correctionWithdrawal = withdrawal;
            QuestionStatus.Text = "Question result hidden. Checking whether Chrome withdrawal reached the server.";
        }
        return withdrawal;
    }

    private async Task ShowCorrectionWithdrawal(Task<QuestionRevocation> withdrawal)
    {
        var status = await withdrawal;
        if (correctionWithdrawal != withdrawal) return;
        correctionWithdrawal = null;
        QuestionStatus.Text = status switch {
            QuestionRevocation.NoAdmission => "Question withdrawn before Chrome admission.",
            QuestionRevocation.Admitted => "Question withdrawn. An admitted call may have run. Its result is hidden.",
            QuestionRevocation.AdmissionUnknown => "Question withdrawn. Earlier provider admission could not be determined.",
            _ => "Question result hidden. Remote withdrawal could not be confirmed.",
        };
    }

    private async Task CancelActiveQuestion()
    {
        ClearQuestionAnswer();
        try { if (questionWorkflow is { } workflow) await workflow.Cancel(); }
        catch (Exception) { QuestionStatus.Text = "The question was interrupted. The attempt may remain unresolved."; }
    }

    private void ClearQuestionAnswer()
    {
        lastQuestion = null;
        QuestionAnswer.Clear();
        QuestionAnswer.Visibility = Visibility.Collapsed;
        QuestionCitationButton.Visibility = Visibility.Collapsed;
        QuestionQuote.Clear();
        QuestionQuote.Visibility = Visibility.Collapsed;
    }
}
