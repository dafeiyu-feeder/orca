#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static volatile pid_t g_child = 0;

static void forward_sig(int sig) {
  if (g_child > 0) {
    kill(g_child, sig);
  }
}

int main(int argc, char **argv) {
  const char *script = SCRIPT;
  int direct_exec = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "acp") == 0 ||
        strcmp(argv[i], "usage") == 0 ||
        strcmp(argv[i], "/usage") == 0 ||
        strcmp(argv[i], "--version") == 0 ||
        strcmp(argv[i], "-v") == 0) {
      direct_exec = 1;
      break;
    }
  }
  if (direct_exec) {
    char **nargv = calloc((size_t)argc + 3, sizeof(char *));
    if (!nargv) return 127;
    nargv[0] = NODE;
    nargv[1] = (char *)script;
    for (int i = 1; i < argc; i++) nargv[i + 1] = argv[i];
    execv(nargv[0], nargv);
    return 127;
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = forward_sig;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  sigaction(SIGHUP, &sa, NULL);

  char pid_str[32];
  snprintf(pid_str, sizeof(pid_str), "%d", (int)getpid());
  pid_t child = fork();
  if (child < 0) return 127;
  if (child == 0) {
    char **nargv = calloc((size_t)argc + 5, sizeof(char *));
    if (!nargv) _exit(127);
    nargv[0] = NODE;
    nargv[1] = (char *)script;
    nargv[2] = "--tui-child";
    nargv[3] = pid_str;
    for (int i = 1; i < argc; i++) nargv[i + 3] = argv[i];
    execv(nargv[0], nargv);
    _exit(127);
  }
  g_child = child;
  int status = 0;
  while (waitpid(child, &status, 0) < 0 && errno == EINTR) {}
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}

